'use strict';
// Minimal HTTP(S) client with optional local proxy routing.
// Supports SOCKS5 (Tor's default 127.0.0.1:9050, with optional user/pass) and
// HTTP CONNECT proxies (e.g. Privoxy 127.0.0.1:8118). No third-party deps.
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { ToolError } = require('../errors');

const MAX_REDIRECTS = 5;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function abortError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  err.aborted = true;
  return err;
}

function isOnionHost(hostname) {
  if (!hostname) return false;
  let h = String(hostname).trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  h = h.replace(/\.$/, '');
  return h.endsWith('.onion');
}

// Parses a proxy string into a descriptor. A bare "host:port" defaults to
// socks5:// because that is Tor's standard local endpoint.
function parseProxy(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let candidate = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `socks5://${candidate}`;
  let u;
  try {
    u = new URL(candidate);
  } catch {
    throw new ToolError(`代理地址无效：${text}（示例 socks5://127.0.0.1:9050）`);
  }
  const protocol = u.protocol.toLowerCase();
  if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(protocol)) {
    throw new ToolError(`不支持的代理协议：${protocol.replace(':', '')}（支持 socks5:// 或 http://）`);
  }
  let host = u.hostname;
  if (!host) throw new ToolError(`代理地址缺少主机：${text}`);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const socks = protocol === 'socks5:' || protocol === 'socks5h:';
  const port = u.port ? Number(u.port) : socks ? 9050 : protocol === 'https:' ? 443 : 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError(`代理端口无效：${text}`);
  }
  if (u.pathname && u.pathname !== '/') {
    throw new ToolError(`代理地址不应包含路径：${text}`);
  }
  return {
    protocol: socks ? 'socks5' : 'http',
    scheme: protocol.replace(':', ''),
    host,
    port,
    secure: protocol === 'https:',
    username: u.username ? decodeURIComponent(u.username) : '',
    password: u.password ? decodeURIComponent(u.password) : '',
  };
}

function ipv6ToBuffer(ip) {
  let addr = ip.replace(/%.*$/, '');
  let head = [];
  let tail = [];
  const halves = addr.split('::');
  const parse = (s) => (s ? s.split(':') : []);
  if (halves.length > 1) {
    head = parse(halves[0]);
    tail = parse(halves[1]);
  } else {
    head = parse(addr);
  }
  const expandIpv4 = (parts) => {
    if (!parts.length) return parts;
    const last = parts[parts.length - 1];
    if (last.includes('.')) {
      const oct = last.split('.').map(Number);
      return [...parts.slice(0, -1), ((oct[0] << 8) | oct[1]).toString(16), ((oct[2] << 8) | oct[3]).toString(16)];
    }
    return parts;
  };
  head = expandIpv4(head);
  tail = expandIpv4(tail);
  const missing = 8 - head.length - tail.length;
  const words = [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail].map((w) => parseInt(w, 16) || 0);
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(words[i] || 0, i * 2);
  return buf;
}

function connectTransport(opts, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let socket;
    if (opts.secure) {
      const tlsOpts = {
        servername: opts.servername,
        rejectUnauthorized: opts.rejectUnauthorized !== false,
        ALPNProtocols: ['http/1.1'],
      };
      if (opts.socket) tlsOpts.socket = opts.socket;
      else {
        tlsOpts.host = opts.host;
        tlsOpts.port = opts.port;
      }
      socket = tls.connect(tlsOpts);
    } else {
      if (opts.socket) return resolve(opts.socket);
      socket = net.connect({ host: opts.host, port: opts.port });
    }
    let settled = false;
    const readyEvent = opts.secure ? 'secureConnect' : 'connect';
    const cleanup = () => {
      socket.off(readyEvent, onReady);
      socket.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      const code = err.code ? `（${err.code}）` : '';
      const label = opts.label || '目标';
      const where = opts.host ? `${opts.host}:${opts.port}` : '';
      reject(new ToolError(`无法连接${label}${where ? ` ${where}` : ''}${code}${err.message && !code ? `：${err.message}` : ''}`));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(abortError());
    };
    socket.once(readyEvent, onReady);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Reads exactly `bytes` from a paused socket and puts any excess back.
function readExact(socket, bytes, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total < bytes) return;
      const all = Buffer.concat(chunks, total);
      socket.pause();
      if (all.length > bytes) socket.unshift(all.subarray(bytes));
      finish(null, all.subarray(0, bytes));
    };
    const onError = (err) => finish(new ToolError(`代理连接错误：${err.message}`));
    const onClose = () => finish(new ToolError('代理连接在握手过程中关闭'));
    const onAbort = () => {
      socket.destroy();
      finish(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.resume();
  });
}

// Reads until `delimiter` appears (inclusive), capped at maxBytes.
function readUntil(socket, delimiter, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      const all = Buffer.concat(chunks, total);
      const idx = all.indexOf(delimiter);
      if (idx !== -1) {
        const end = idx + delimiter.length;
        socket.pause();
        if (all.length > end) socket.unshift(all.subarray(end));
        finish(null, all.subarray(0, end));
        return;
      }
      if (total > maxBytes) finish(new ToolError('代理响应头过长'));
    };
    const onError = (err) => finish(new ToolError(`代理连接错误：${err.message}`));
    const onClose = () => finish(new ToolError('代理连接在握手过程中关闭'));
    const onAbort = () => {
      socket.destroy();
      finish(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.resume();
  });
}

async function socks5Handshake(socket, proxy, host, port, signal) {
  const hasAuth = !!(proxy.username || proxy.password);
  const methods = hasAuth ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));
  const greeting = await readExact(socket, 2, signal);
  if (greeting[0] !== 0x05) throw new ToolError('SOCKS5 代理响应无效');
  if (greeting[1] === 0xff) throw new ToolError('SOCKS5 代理不接受提供的认证方式');
  if (greeting[1] === 0x02) {
    if (!hasAuth) throw new ToolError('SOCKS5 代理要求用户名和密码认证');
    const user = Buffer.from(proxy.username, 'utf8');
    const pass = Buffer.from(proxy.password, 'utf8');
    if (user.length > 255 || pass.length > 255) throw new ToolError('SOCKS5 代理用户名或密码过长');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const authRep = await readExact(socket, 2, signal);
    if (authRep[0] !== 0x01) throw new ToolError('SOCKS5 代理认证响应无效');
    if (authRep[1] !== 0x00) throw new ToolError('SOCKS5 代理认证失败');
  } else if (greeting[1] !== 0x00) {
    throw new ToolError(`SOCKS5 代理要求不支持的认证方式（${greeting[1]}）`);
  }

  // Always send domain names so .onion addresses are resolved by the proxy (Tor).
  const ipVersion = net.isIP(host);
  let addr;
  if (ipVersion === 4) {
    addr = Buffer.from([0x01, ...host.split('.').map(Number)]);
  } else if (ipVersion === 6) {
    addr = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host)]);
  } else {
    const domain = Buffer.from(host.replace(/\.$/, ''), 'utf8');
    if (domain.length > 255) throw new ToolError('目标主机名过长');
    addr = Buffer.concat([Buffer.from([0x03, domain.length]), domain]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));

  const reply = await readExact(socket, 4, signal);
  if (reply[0] !== 0x05) throw new ToolError('SOCKS5 代理响应无效');
  if (reply[1] !== 0x00) {
    const reasons = {
      1: '常规失败',
      2: '规则不允许',
      3: '网络不可达',
      4: '主机不可达',
      5: '连接被拒绝',
      6: 'TTL 过期',
      7: '不支持的命令',
      8: '不支持的地址类型',
    };
    throw new ToolError(`SOCKS5 代理连接失败：${reasons[reply[1]] || `错误码 ${reply[1]}`}`);
  }
  let rest;
  if (reply[3] === 0x01) rest = 4 + 2;
  else if (reply[3] === 0x04) rest = 16 + 2;
  else if (reply[3] === 0x03) {
    const len = (await readExact(socket, 1, signal))[0];
    rest = len + 2;
  } else {
    throw new ToolError('SOCKS5 代理返回了未知地址类型');
  }
  await readExact(socket, rest, signal);
}

async function httpProxyConnect(socket, proxy, host, port, signal) {
  const authority = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  let req = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
  if (proxy.username || proxy.password) {
    const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64');
    req += `Proxy-Authorization: Basic ${token}\r\n`;
  }
  req += '\r\n';
  socket.write(req);
  const head = await readUntil(socket, Buffer.from('\r\n\r\n'), 16384, signal);
  const statusLine = head.toString('latin1').split('\r\n')[0] || '';
  const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
  if (!m) throw new ToolError('HTTP 代理响应无效');
  if (m[1] !== '200') throw new ToolError(`HTTP 代理连接失败：${statusLine.trim()}`);
}

async function openSocket(u, proxy, signal) {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const onion = isOnionHost(host);
  const isIp = net.isIP(host);
  let socket;
  if (proxy) {
    socket = await connectTransport(
      {
        host: proxy.host,
        port: proxy.port,
        secure: proxy.secure,
        servername: proxy.secure && !net.isIP(proxy.host) ? proxy.host : undefined,
        label: '代理',
      },
      signal
    );
    try {
      if (proxy.protocol === 'socks5') await socks5Handshake(socket, proxy, host, port, signal);
      else await httpProxyConnect(socket, proxy, host, port, signal);
      // Handshake readers pause the socket; none of these protocols send data
      // before the client request, so resuming here is safe.
      socket.resume();
      if (u.protocol === 'https:') {
        socket = await connectTransport(
          {
            socket,
            secure: true,
            servername: isIp ? undefined : host,
            // v3 onion services are authenticated by the onion address itself;
            // public CAs cannot issue certificates for .onion hostnames.
            rejectUnauthorized: !onion,
            label: '目标',
            host,
            port,
          },
          signal
        );
      }
    } catch (err) {
      socket.destroy();
      throw err;
    }
  } else {
    socket = await connectTransport(
      {
        host,
        port,
        secure: u.protocol === 'https:',
        servername: isIp ? undefined : host,
        label: '目标',
      },
      signal
    );
  }
  return socket;
}

function buildHeaders(u, method, opts) {
  const headers = {
    'user-agent': 'Phaethon/0.1',
    'accept-encoding': 'identity',
    connection: 'close',
  };
  const given = opts.headers || {};
  const lowerKeys = new Map();
  for (const [k, v] of Object.entries(given)) {
    if (v === undefined || v === null) continue;
    headers[k] = String(v);
    lowerKeys.set(k.toLowerCase(), k);
  }
  if (!lowerKeys.has('host')) headers.host = u.host;
  if (!lowerKeys.has('user-agent')) headers['user-agent'] = 'Phaethon/0.1';
  if (opts.body !== undefined && opts.body !== null && method !== 'GET' && method !== 'HEAD') {
    if (!lowerKeys.has('content-length') && !lowerKeys.has('transfer-encoding')) {
      headers['content-length'] = String(Buffer.byteLength(opts.body));
    }
  }
  // Remove any user-provided connection header conflict? keep user value.
  return headers;
}

function wrapResponse(res) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase();
  let source = res;
  let decoder = null;
  if (enc === 'gzip' || enc === 'x-gzip') decoder = zlib.createGunzip();
  else if (enc === 'deflate') decoder = zlib.createInflate();
  else if (enc === 'br') decoder = zlib.createBrotliDecompress();
  if (decoder) {
    source = res.pipe(decoder);
    res.on('error', (err) => decoder.destroy(err));
    res.on('aborted', () => decoder.destroy(new Error('响应中断')));
  }
  const stream = Readable.toWeb(source);
  const headers = {
    get(name) {
      const v = res.headers[String(name).toLowerCase()];
      return v === undefined ? null : Array.isArray(v) ? v.join(', ') : String(v);
    },
    entries() {
      const out = [];
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) out.push([k, String(item)]);
        else out.push([k, String(v)]);
      }
      return out;
    },
  };
  const collect = async () => {
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    const limit = 2000000;
    try {
      while (size < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        chunks.push(buf);
        size += buf.length;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || '',
    headers,
    body: stream,
    text: collect,
    json: async () => JSON.parse(await collect()),
    _res: res,
  };
}

function sendOnce(u, opts, proxy, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    let promiseSettled = false;
    let done = false;
    let req = null;
    let res = null;
    let socket = null;
    let agent = null;
    let timer = null;

    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try {
        agent?.destroy();
      } catch {
        /* ignore */
      }
    };

    const fail = (err) => {
      if (done) return;
      if (res && !res.destroyed) {
        cleanup();
        res.destroy(err);
        return;
      }
      if (promiseSettled) return;
      promiseSettled = true;
      cleanup();
      try {
        req?.destroy();
      } catch {
        /* ignore */
      }
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      reject(err);
    };

    const onAbort = () => fail(abortError());
    timer = setTimeout(() => fail(new ToolError(`请求失败：超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    if (signal) {
      if (signal.aborted) return fail(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }

    (async () => {
      try {
        socket = await openSocket(u, proxy, signal);
        if (done) {
          socket.destroy();
          return;
        }
        socket.on('error', () => {});
        agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => socket;
        const method = (opts.method || 'GET').toUpperCase();
        const headers = buildHeaders(u, method, opts);
        req = http.request(
          {
            host: u.hostname.replace(/^\[|\]$/g, ''),
            port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
            path: `${u.pathname || '/'}${u.search || ''}`,
            method,
            headers,
            agent,
          },
          (response) => {
            res = response;
            if (done) {
              res.destroy();
              return;
            }
            promiseSettled = true;
            res.on('error', () => {});
            res.once('end', cleanup);
            res.once('close', cleanup);
            resolve(wrapResponse(res));
          }
        );
        req.on('error', (err) => {
          if (!promiseSettled) {
            const wrapped = err instanceof ToolError ? err : new ToolError(`请求失败：${err.message}`);
            fail(wrapped);
          }
        });
        if (opts.body !== undefined && opts.body !== null && method !== 'GET' && method !== 'HEAD') {
          req.end(opts.body);
        } else {
          req.end();
        }
      } catch (err) {
        if (done) {
          try {
            socket?.destroy();
          } catch {
            /* ignore */
          }
          return;
        }
        fail(err instanceof ToolError ? err : new ToolError(`请求失败：${err.message}`));
      }
    })();
  });
}

/**
 * Performs an HTTP(S) request with redirect handling and optional proxy use.
 * - .onion hosts always go through `web.proxy`; without one a clear error is thrown.
 * - `web.proxyAll === true` routes every request through the proxy.
 * opts: { method, headers, body, timeoutMs }
 */
async function requestUrl(url, opts = {}, signal, web = {}) {
  let current = String(url);
  let method = (opts.method || (opts.body !== undefined && opts.body !== null ? 'POST' : 'GET')).toUpperCase();
  let body = opts.body;
  let headers = { ...(opts.headers || {}) };
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 20000);
  const deadline = Date.now() + timeoutMs;

  const proxy = parseProxy(web.proxy);
  const proxyAll = web.proxyAll === true;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let u;
    try {
      u = new URL(current);
    } catch {
      throw new ToolError(`无效的 URL：${current}`);
    }
    if (!['http:', 'https:'].includes(u.protocol)) throw new ToolError('只支持 http/https URL');
    const onion = isOnionHost(u.hostname);
    if (onion && !proxy) {
      throw new ToolError('访问 .onion 站点需要先配置本地代理（Tor），请在设置 → 工具能力中填写，例如 socks5://127.0.0.1:9050');
    }
    const useProxy = !!proxy && (onion || proxyAll);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ToolError('请求失败：超时');

    const res = await sendOnce(u, { method, headers, body }, useProxy ? proxy : null, signal, remaining);
    const location = res.headers.get('location');
    if (REDIRECT_CODES.has(res.status) && location) {
      let next;
      try {
        next = new URL(location, u).toString();
      } catch {
        return res;
      }
      try {
        res._res.destroy();
      } catch {
        /* ignore */
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        const cleaned = {};
        for (const [k, v] of Object.entries(headers)) {
          const lk = k.toLowerCase();
          if (lk === 'content-type' || lk === 'content-length') continue;
          cleaned[k] = v;
        }
        headers = cleaned;
      }
      current = next;
      continue;
    }
    return res;
  }
  throw new ToolError('请求失败：重定向次数过多');
}

module.exports = { requestUrl, parseProxy, isOnionHost, ipv6ToBuffer };
