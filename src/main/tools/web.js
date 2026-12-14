'use strict';
const { ToolError } = require('../errors');
const { requestUrl } = require('./net');

const DDG_ONION = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Phaethon/0.1';

function decodeEntities(s) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
    mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', copy: '©',
  };
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (m, code) => {
      if (code[0] === '#') {
        const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        if (Number.isFinite(n) && n > 0 && n < 0x110000) {
          try {
            return String.fromCodePoint(n);
          } catch {
            return m;
          }
        }
        return m;
      }
      return named[code.toLowerCase()] ?? m;
    })
    .replace(/&nbsp;/g, ' ');
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function extractTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (m) return stripTags(m[1]);
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return h1 ? stripTags(h1[1]) : '';
}

function htmlToText(html) {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template|iframe|nav|footer|header|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/blockquote)[^>]*>/gi, '\n');
  s = s.replace(/<li[^>]*>/gi, '\n- ');
  s = s.replace(/<h([1-6])[^>]*>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v\r]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

async function readLimited(res, limit) {
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, limit);
  const chunks = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size >= limit) {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8').slice(0, limit);
}

function request(web, url, opts = {}, signal) {
  return requestUrl(
    url,
    {
      ...opts,
      headers: { 'user-agent': UA, ...(opts.headers || {}) },
    },
    signal,
    web
  );
}

function parseDdg(html, max) {
  const results = [];
  // html.duckduckgo.com style
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) && results.length < max) {
    let href = decodeEntities(m[1]);
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1]);
    const title = stripTags(m[2]);
    if (title) results.push({ title, url: href, snippet: '' });
  }
  if (!results.length) {
    // lite.duckduckgo.com style
    const liteRe = /<a[^>]+class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = liteRe.exec(html)) && results.length < max) {
      let href = decodeEntities(m[1]);
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg) href = decodeURIComponent(uddg[1]);
      const title = stripTags(m[2]);
      if (title) results.push({ title, url: href, snippet: '' });
    }
  }
  // collect snippets in order
  const snippets = [];
  const snipRe = /class=['"](?:result__snippet|result-snippet)['"][^>]*>([\s\S]*?)<\/(?:a|td|div)>/gi;
  while ((m = snipRe.exec(html))) snippets.push(stripTags(m[1]));
  results.forEach((r, i) => {
    r.snippet = snippets[i] || '';
  });
  return results;
}

function buildWebTools(config, pm) {
  const enabled = () => config().tools.web !== false;

  const web_search = {
    group: 'web',
    name: 'web_search',
    enabled,
    description: 'Search the web. Returns titles, URLs and snippets. Supports Tor via proxy settings.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        max_results: { type: 'integer', description: '1-10 (default 5)' },
      },
      required: ['query'],
    },
    timeout: 30000,
    async handler(args, ctx) {
      const web = config().web;
      const max = Math.min(10, Math.max(1, args.max_results || 5));
      let results = [];
      if (web.engine === 'searxng') {
        const base = String(web.searxngUrl || '').replace(/\/+$/, '');
        if (!base) throw new ToolError('未配置 SearXNG 地址');
        const res = await request(
          web,
          `${base}/search?q=${encodeURIComponent(args.query)}&format=json`,
          { headers: { accept: 'application/json' } },
          ctx.signal
        );
        if (!res.ok) throw new ToolError(`SearXNG 返回 HTTP ${res.status}`);
        const data = await res.json();
        results = (data.results || []).slice(0, max).map((r) => ({ title: r.title || '', url: r.url || '', snippet: r.content || '' }));
      } else {
        const onionSearch = web.engine === 'duckduckgo-onion';
        const base = onionSearch ? `http://${DDG_ONION}` : 'https://html.duckduckgo.com';
        const url = `${base}/html/?q=${encodeURIComponent(args.query)}`;
        const res = await request(web, url, { headers: { accept: 'text/html' } }, ctx.signal);
        if (!res.ok) throw new ToolError(`搜索服务返回 HTTP ${res.status}`);
        const html = await readLimited(res, 800000);
        results = parseDdg(html, max);
        if (!results.length && !onionSearch) {
          const lite = await request(
            web,
            `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(args.query)}`,
            { headers: { accept: 'text/html' } },
            ctx.signal
          );
          if (lite.ok) results = parseDdg(await readLimited(lite, 800000), max);
        }
      }
      if (!results.length) return { output: `没有找到与 "${args.query}" 相关的结果（可能被搜索服务限流）`, meta: { count: 0 } };
      const out = results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`.trimEnd())
        .join('\n');
      return { output: out, meta: { count: results.length } };
    },
  };

  const fetch_page = {
    group: 'web',
    name: 'fetch_page',
    enabled,
    description: 'Fetch a web page (.onion supported via configured local proxy) and extract readable text.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        max_chars: { type: 'integer', description: 'Max characters to return (default 8000, max 30000)' },
      },
      required: ['url'],
    },
    timeout: 30000,
    async handler(args, ctx) {
      const web = config().web;
      const res = await request(web, args.url, { headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5' } }, ctx.signal);
      const type = res.headers.get('content-type') || '';
      const raw = await readLimited(res, 2000000);
      const max = Math.min(30000, Math.max(500, args.max_chars || 8000));
      let title;
      let text;
      if (type.includes('json')) {
        title = '';
        try {
          text = JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
          text = raw;
        }
      } else if (type.includes('html') || /<html|<body|<p/i.test(raw.slice(0, 2000))) {
        title = extractTitle(raw);
        text = htmlToText(raw);
      } else {
        title = '';
        text = raw.trim();
      }
      if (!text) text = '(页面没有可提取的正文)';
      const clipped = text.length > max ? `${text.slice(0, max)}\n… [内容已截断，原文 ${text.length} 字符]` : text;
      // A non-2xx status is still a valid HTTP answer: the host answered, so it is
      // reachable. Report it as data instead of turning it into a tool failure.
      const statusLine = res.ok ? '' : `HTTP ${res.status} ${res.statusText}（服务器已应答，主机可达；4xx/5xx 表示该路径或服务不可用，而非网络不通）\n`;
      return {
        output: `${statusLine}${title ? `Title: ${title}\n` : ''}URL: ${args.url}\n\n${clipped}`,
        meta: { title, chars: text.length, status: res.status, ok: res.ok },
      };
    },
  };

  const http_request = {
    group: 'web',
    name: 'http_request',
    enabled,
    description: 'Make an HTTP request (GET/POST/PUT/PATCH/DELETE/HEAD) and return status, headers and body.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] },
        headers: { type: 'object', description: 'HTTP headers as key-value object' },
        body: { type: 'string', description: 'Request body' },
        timeout: { type: 'integer', description: 'Timeout in ms (default 20000)' },
      },
      required: ['url'],
    },
    timeout: 35000,
    async handler(args, ctx) {
      const headers = {};
      if (args.headers) {
        for (const [k, v] of Object.entries(args.headers)) headers[k] = String(v);
      }
      const web = config().web;
      const res = await request(
        web,
        args.url,
        {
          method: args.method || (args.body ? 'POST' : 'GET'),
          headers,
          body: args.body,
          timeoutMs: args.timeout ? Math.min(60000, Math.max(1000, args.timeout)) : 20000,
        },
        ctx.signal
      );
      const body = await readLimited(res, 300000);
      const headerLines = [];
      for (const [k, v] of res.headers.entries()) {
        if (['content-type', 'content-length', 'location', 'server'].includes(k)) headerLines.push(`${k}: ${v}`);
      }
      const text = body.slice(0, 8000);
      // The request completed and the server answered; a 4xx/5xx is a response,
      // not a transport failure. Only thrown errors (connect/timeout/proxy) mark
      // the tool as failed. This prevents "HTTP 404" being read as "unreachable".
      return {
        output: `HTTP ${res.status} ${res.statusText}\n${headerLines.join('\n')}\n\n${text}${body.length > text.length ? '\n… [响应体已截断]' : ''}`,
        meta: { status: res.status, ok: res.ok },
      };
    },
  };

  return [web_search, fetch_page, http_request];
}

module.exports = { buildWebTools, htmlToText, decodeEntities, parseDdg };
