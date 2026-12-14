'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { defaults } = require('../src/main/config');
const { PermissionManager } = require('../src/main/permissions');
const { createRegistry, ShellManager } = require('../src/main/tools');

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phaethon-tools-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const cfg = defaults(dir);
  cfg.permissions.workspace = ws;
  cfg.permissions.commandPolicy = opts.commandPolicy || 'allow';
  const asks = [];
  const pm = new PermissionManager({
    getConfig: () => cfg,
    ask: async (req) => {
      asks.push(req);
      return opts.decision || 'allow';
    },
  });
  const shellManager = new ShellManager();
  const registry = createRegistry({ pm, config: () => cfg, shellManager });
  const ctx = (extra = {}) => ({
    conversationId: 'c1',
    workspace: ws,
    signal: new AbortController().signal,
    defaultTimeout: 15000,
    maxOutputChars: 8000,
    onOutput: opts.onOutput || (() => {}),
    onCleanup: () => {},
    ...extra,
  });
  return { dir, ws, cfg, asks, pm, shellManager, registry, ctx };
}

test('file tools: create, read, edit, list, search, grep, replace, rename, delete, batch', async () => {
  const { ws, registry, ctx, asks } = setup();
  const exec = (name, args, c = ctx()) => registry.execute(name, args, c);

  let r = await exec('create_file', { path: 'src/app.js', content: 'const a = 1;\nconst b = 2;\n' });
  assert.match(r.output, /已创建/);
  assert.equal(fs.readFileSync(path.join(ws, 'src/app.js'), 'utf8'), 'const a = 1;\nconst b = 2;\n');

  // create existing fails unless overwrite (overwrite requires confirmation)
  await assert.rejects(() => exec('create_file', { path: 'src/app.js', content: 'x' }), /已存在/);
  r = await exec('create_file', { path: 'src/app.js', content: 'override', overwrite: true });
  assert.equal(fs.readFileSync(path.join(ws, 'src/app.js'), 'utf8'), 'override');
  assert.equal(asks.length, 1);
  assert.match(asks[0].title, /覆盖/);
  await exec('create_file', { path: 'src/app.js', content: 'const a = 1;\nconst b = 2;\n', overwrite: true });

  r = await exec('read_file', { path: 'src/app.js', offset: 1, limit: 1 });
  assert.match(r.output, /1\tconst a = 1;/);
  assert.match(r.output, /lines 1-1 of 3/);

  r = await exec('edit_file', { path: 'src/app.js', old_text: 'const b = 2;', new_text: 'const b = 3;' });
  assert.match(r.output, /替换 1 处/);
  assert.match(fs.readFileSync(path.join(ws, 'src/app.js'), 'utf8'), /const b = 3;/);
  await assert.rejects(() => exec('edit_file', { path: 'src/app.js', old_text: 'nope', new_text: 'x' }), /未找到/);

  await exec('make_dir', { path: 'lib/util' });
  await exec('create_file', { path: 'lib/util/math.js', content: 'export const b = 3;\n' });
  r = await exec('list_dir', { path: '.', depth: 3 });
  assert.match(r.output, /src\//);
  assert.match(r.output, /math\.js/);

  r = await exec('search_files', { pattern: '*.js' });
  assert.match(r.output, /src\/app\.js/);
  assert.match(r.output, /lib\/util\/math\.js/);

  r = await exec('grep_files', { pattern: 'const b' });
  assert.match(r.output, /src\/app\.js:2/);
  assert.match(r.output, /lib\/util\/math\.js:1/);

  r = await exec('replace_in_files', { pattern: '3', replacement: '42', glob: '*.js', dry_run: true });
  assert.match(r.output, /预览/);
  assert.match(fs.readFileSync(path.join(ws, 'src/app.js'), 'utf8'), /const b = 3;/);
  r = await exec('replace_in_files', { pattern: '3', replacement: '42', glob: '*.js' });
  assert.match(r.output, /已替换 2 个文件/);
  assert.match(fs.readFileSync(path.join(ws, 'src/app.js'), 'utf8'), /const b = 42;/);

  r = await exec('move_file', { from: 'src/app.js', to: 'src/main.js' });
  assert.ok(fs.existsSync(path.join(ws, 'src/main.js')));

  r = await exec('batch_files', {
    operations: [
      { op: 'create', path: 'a.txt', content: 'A' },
      { op: 'create', path: 'b.txt', content: 'B' },
      { op: 'rename', from: 'b.txt', to: 'c.txt' },
      { op: 'delete', path: 'a.txt' },
    ],
  });
  assert.match(r.output, /完成 4 个操作/);
  assert.ok(fs.existsSync(path.join(ws, 'c.txt')));
  assert.ok(!fs.existsSync(path.join(ws, 'a.txt')));

  // delete asks
  const before = asks.length;
  r = await exec('delete_file', { path: 'c.txt' });
  assert.match(r.output, /已删除/);
  assert.ok(asks.length > before);
});

test('file tools reject invalid args, path traversal and denied delete', async () => {
  const { ws, registry, ctx, asks } = setup({ decision: 'deny' });
  fs.writeFileSync(path.join(ws, 'keep.txt'), 'keep');
  await assert.rejects(() => registry.execute('read_file', { path: 'keep.txt', bogus: 1 }, ctx()), /未知参数/);
  await assert.rejects(() => registry.execute('nope', {}, ctx()), /未知工具/);
  await assert.rejects(() => registry.execute('read_file', {}, ctx()), /缺少必填参数/);
  await assert.rejects(() => registry.execute('delete_file', { path: 'keep.txt' }, ctx()), /拒绝/);
  assert.ok(fs.existsSync(path.join(ws, 'keep.txt')));
  assert.equal(asks[0].kind, 'path');
  await assert.rejects(() => registry.execute('read_file', { path: '../../../etc/passwd' }, ctx()), /拒绝/);
});

test('shell tools: streaming output, exit code, timeout, background process control', async () => {
  const chunks = [];
  const { registry, ctx } = setup({ onOutput: (ev) => chunks.push(ev.chunk) });
  const c = ctx({ defaultTimeout: 20000 });

  let r = await registry.execute('run_command', { command: 'echo hello; echo oops >&2' }, c);
  assert.match(r.output, /exit code: 0/);
  assert.match(r.output, /hello/);
  assert.match(r.output, /oops/);
  assert.equal(r.isError, false);
  assert.ok(chunks.join('').includes('hello'));

  r = await registry.execute('run_command', { command: 'echo bad; exit 3' }, c);
  assert.match(r.output, /exit code: 3/);
  assert.equal(r.isError, true);

  // timeout
  await assert.rejects(
    () => registry.execute('run_command', { command: 'sleep 5', timeout: 1000 }, c),
    /超时/
  );

  // background process + output + kill
  r = await registry.execute('run_command', { command: 'echo started; sleep 30', background: true }, c);
  const procId = r.meta.processId;
  assert.ok(procId);
  await new Promise((res) => setTimeout(res, 300));
  let out = await registry.execute('manage_process', { action: 'output', id: procId }, c);
  assert.match(out.output, /started/);
  let list = await registry.execute('manage_process', { action: 'list' }, c);
  assert.match(list.output, new RegExp(procId));
  const kill = await registry.execute('manage_process', { action: 'kill', id: procId }, c);
  assert.match(kill.output, /已终止/);
  await new Promise((res) => setTimeout(res, 700));
  out = await registry.execute('manage_process', { action: 'output', id: procId }, c);
  assert.match(out.output, /exited/);
});

test('system and json tools work', async () => {
  const { registry, ctx } = setup();
  const r1 = await registry.execute('system_info', {}, ctx());
  assert.match(r1.output, /os:/);
  const r2 = await registry.execute('current_time', { timezone: 'UTC' }, ctx());
  assert.match(r2.output, /ISO:/);
  const r3 = await registry.execute('json_process', { action: 'parse', data: '[1,2]' }, ctx());
  assert.match(r3.output, /array\(2\)/);
  const r4 = await registry.execute('json_process', { action: 'query', data: '{"a":[{"b":7}]}', path: 'a.0.b' }, ctx());
  assert.equal(r4.output, '7');
  let todos = null;
  const c = ctx({ setTodos: (t) => (todos = t) });
  const r5 = await registry.execute('update_todos', { todos: [{ content: '步骤一', status: 'done' }] }, c);
  assert.match(r5.output, /1\/1/);
  assert.equal(todos[0].content, '步骤一');
});

test('web tools: fetch_page, http_request, searxng search, and disabling web tools', async () => {
  const http = require('node:http');
  const server = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>测试页面</title><script>bad()</script></head><body><h1>标题</h1><p>正文内容 &amp; 更多</p><nav>导航</nav></body></html>');
      } else if (req.url.startsWith('/search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results: [{ title: '结果一', url: 'https://example.org/a', content: '摘要一' }, { title: '结果二', url: 'https://example.org/b', content: '摘要二' }] }));
      } else if (req.url === '/echo') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ method: req.method, body: raw }));
        });
      } else {
        res.writeHead(404);
        res.end('missing');
      }
    });
    s.listen(0, '127.0.0.1', () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
  try {
    const { registry, cfg, ctx } = setup();
    cfg.web.engine = 'searxng';
    cfg.web.searxngUrl = server.url;
    const c = ctx({ defaultTimeout: 10000 });

    let r = await registry.execute('fetch_page', { url: `${server.url}/page` }, c);
    assert.match(r.output, /Title: 测试页面/);
    assert.match(r.output, /正文内容 & 更多/);
    assert.ok(!r.output.includes('bad()'));
    assert.ok(!r.output.includes('导航'));

    r = await registry.execute('http_request', { url: `${server.url}/echo`, method: 'POST', body: 'ping' }, c);
    assert.match(r.output, /HTTP 201/);
    assert.match(r.output, /"body":"ping"/);

    r = await registry.execute('web_search', { query: '本地模型', max_results: 2 }, c);
    assert.match(r.output, /1\. 结果一/);
    assert.match(r.output, /https:\/\/example\.org\/a/);
    assert.match(r.output, /摘要二/);

    // HTTP 4xx is a valid server answer, not a tool failure: the host is reachable.
    r = await registry.execute('fetch_page', { url: `${server.url}/missing` }, c);
    assert.equal(r.isError, false);
    assert.match(r.output, /HTTP 404/);
    assert.match(r.output, /missing/);
    assert.equal(r.meta.ok, false);
    assert.equal(r.meta.status, 404);

    r = await registry.execute('http_request', { url: `${server.url}/missing`, method: 'HEAD' }, c);
    assert.equal(r.isError, false);
    assert.match(r.output, /HTTP 404/);
    assert.equal(r.meta.status, 404);

    await assert.rejects(() => registry.execute('fetch_page', { url: 'file:///etc/passwd' }, c), /http/);

    cfg.tools.web = false;
    assert.equal(registry.get('fetch_page').enabled(), false);
    assert.ok(!registry.specs().some((t) => t.function.name === 'web_search'));
    await assert.rejects(() => registry.execute('web_search', { query: 'x' }, c), /禁用/);
  } finally {
    await new Promise((r) => server.s.close(r));
  }
});

test('shell resolution adapts to Windows and Linux', () => {
  const sm = new ShellManager();
  const ps = sm.resolveShell('powershell', 'win32');
  assert.equal(ps.file, 'powershell.exe');
  const psArgs = ps.args('dir');
  assert.ok(psArgs.includes('-NoProfile') && psArgs.includes('-Command'));
  assert.ok(psArgs[psArgs.length - 1].includes('dir'));
  const cmd = sm.resolveShell('cmd', 'win32');
  assert.equal(cmd.file, 'cmd.exe');
  assert.deepEqual(cmd.args('dir'), ['/d', '/s', '/c', 'chcp 65001>nul & dir']);
  const winDefault = sm.resolveShell(undefined, 'win32');
  assert.equal(winDefault.name, 'powershell');
  const bashWin = sm.resolveShell('bash', 'win32');
  assert.equal(bashWin.file, 'bash.exe');
  const linuxDefault = sm.resolveShell(undefined, 'linux');
  assert.equal(linuxDefault.name, 'bash');
  assert.deepEqual(linuxDefault.args('echo hi'), ['-c', 'echo hi']);
  const sh = sm.resolveShell('sh', 'linux');
  assert.equal(sh.file, '/bin/sh');
});

function createSocks5Proxy(getTargetPort, opts = {}) {
  const net = require('node:net');
  const seen = [];
  const clients = new Set();
  const auth = opts.username !== undefined;
  const server = net.createServer((client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    let upstream = null;
    const onData = (chunk) => {
      if (stage === 'tunnel') {
        upstream.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = [...buf.subarray(2, 2 + n)];
        buf = buf.subarray(2 + n);
        if (auth) {
          if (!methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0xff]));
            client.end();
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const u = buf.subarray(2, 2 + ulen).toString();
        const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
        buf = buf.subarray(3 + ulen + plen);
        const ok = u === opts.username && p === opts.password;
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) {
          client.end();
          return;
        }
        stage = 'request';
      }
      if (stage === 'request') {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host;
        let off;
        if (atyp === 0x03) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString();
          off = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 4 + 4 + 2) return;
          host = [...buf.subarray(4, 8)].join('.');
          off = 8;
        } else {
          client.destroy();
          return;
        }
        const port = buf.readUInt16BE(off);
        buf = buf.subarray(off + 2);
        seen.push({ host, port });
        stage = 'tunnel';
        upstream = net.connect({ host: '127.0.0.1', port: getTargetPort() }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (buf.length) upstream.write(buf);
          client.removeListener('data', onData);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  return {
    seen,
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(`socks5://127.0.0.1:${server.address().port}`));
      }),
    close: () => {
      for (const c of clients) c.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('web tools: Tor proxy supports .onion pages, redirects, POST, onion search and proxyAll', async () => {
  const http = require('node:http');
  const target = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>洋葱页面</title></head><body><h1>来自 Tor</h1><p>hidden service body</p></body></html>');
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://redirected.onion/page' });
      res.end();
    } else if (req.url === '/echo') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ host: req.headers.host, body: raw }));
      });
    } else if (req.url.startsWith('/html/?q=')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<a class="result__a" href="https://example.onion/a">洋葱结果</a><a class="result__snippet">来自 .onion 的摘要</a>');
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const tport = target.address().port;
  const socks = createSocks5Proxy(() => tport);
  const proxyUrl = await socks.listen();
  try {
    const { registry, cfg, ctx } = setup();
    const c = ctx({ defaultTimeout: 10000 });

    // .onion requires a proxy
    await assert.rejects(() => registry.execute('fetch_page', { url: 'http://abc.onion/page' }, c), /需要先配置本地代理/);

    cfg.web.proxy = proxyUrl;
    cfg.web.proxyAll = false;

    let r = await registry.execute('fetch_page', { url: 'http://abc.onion/page' }, c);
    assert.match(r.output, /Title: 洋葱页面/);
    assert.match(r.output, /来自 Tor/);
    assert.deepEqual(socks.seen.at(-1), { host: 'abc.onion', port: 80 });

    // Regular URLs stay direct when proxyAll is off
    const before = socks.seen.length;
    r = await registry.execute('fetch_page', { url: `http://127.0.0.1:${tport}/page` }, c);
    assert.match(r.output, /洋葱页面/);
    assert.equal(socks.seen.length, before);

    // POST through SOCKS5 with .onion target
    r = await registry.execute('http_request', { url: 'http://abc.onion/echo', method: 'POST', body: 'payload' }, c);
    assert.match(r.output, /HTTP 200/);
    assert.match(r.output, /"body":"payload"/);
    assert.match(r.output, /"host":"abc.onion"/);

    // Redirect from a direct URL to .onion switches to the proxy
    r = await registry.execute('http_request', { url: `http://127.0.0.1:${tport}/redirect` }, c);
    assert.match(r.output, /HTTP 200/);
    assert.deepEqual(socks.seen.at(-1), { host: 'redirected.onion', port: 80 });

    // DuckDuckGo .onion search engine
    cfg.web.engine = 'duckduckgo-onion';
    r = await registry.execute('web_search', { query: 'tor test', max_results: 3 }, c);
    assert.match(r.output, /洋葱结果/);
    assert.match(r.output, /来自 \.onion 的摘要/);
    assert.equal(socks.seen.at(-1).host, 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion');

    // proxyAll routes ordinary hosts through Tor too
    cfg.web.engine = 'searxng';
    cfg.web.proxyAll = true;
    before === socks.seen.length;
    r = await registry.execute('http_request', { url: `http://127.0.0.1:${tport}/echo` }, c);
    assert.match(r.output, /HTTP 200/);
    assert.deepEqual(socks.seen.at(-1), { host: '127.0.0.1', port: tport });

    // Invalid proxy configuration produces a clear error
    cfg.web.proxy = 'ftp://127.0.0.1:21';
    cfg.web.proxyAll = false;
    await assert.rejects(() => registry.execute('fetch_page', { url: 'http://abc.onion/page' }, c), /不支持.*ftp/);
  } finally {
    await socks.close();
    await new Promise((r) => target.close(r));
  }
});

test('web tools: HTTP CONNECT proxy, SOCKS5 auth, and proxy parsing', async () => {
  const http = require('node:http');
  const net = require('node:net');
  const { parseProxy, isOnionHost } = require('../src/main/tools/net');

  assert.equal(isOnionHost('abc.onion'), true);
  assert.equal(isOnionHost('ABC.ONION.'), true);
  assert.equal(isOnionHost('onion.example.com'), false);
  assert.equal(parseProxy(''), null);
  assert.deepEqual(
    { ...parseProxy('127.0.0.1:9050'), username: parseProxy('127.0.0.1:9050').username },
    { protocol: 'socks5', scheme: 'socks5', host: '127.0.0.1', port: 9050, secure: false, username: '', password: '' }
  );
  const authed = parseProxy('socks5://user:p%40ss@127.0.0.1:9150');
  assert.equal(authed.username, 'user');
  assert.equal(authed.password, 'p@ss');
  assert.throws(() => parseProxy('ftp://127.0.0.1:21'), /不支持的代理协议/);
  assert.throws(() => parseProxy('nonsense://'), /代理地址无效|不支持的代理协议/);

  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`via proxy ${req.headers.host}`);
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const tport = target.address().port;

  const connects = [];
  const proxyServer = http.createServer();
  proxyServer.on('connect', (req, socket, head) => {
    connects.push(req.url);
    const upstream = net.connect({ host: '127.0.0.1', port: tport }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => {});
  });
  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
  const httpProxy = `http://127.0.0.1:${proxyServer.address().port}`;

  const socks = createSocks5Proxy(() => tport, { username: 'tor', password: 'secret' });
  const socksUrl = await socks.listen();
  try {
    const { registry, cfg, ctx } = setup();
    const c = ctx({ defaultTimeout: 10000 });
    cfg.web.proxy = httpProxy;
    let r = await registry.execute('fetch_page', { url: 'http://hidden.onion/page' }, c);
    assert.match(r.output, /via proxy hidden\.onion/);
    assert.deepEqual(connects, ['hidden.onion:80']);

    cfg.web.proxy = socksUrl.replace('socks5://', 'socks5://tor:secret@');
    r = await registry.execute('fetch_page', { url: 'http://auth.onion/page' }, c);
    assert.match(r.output, /via proxy auth\.onion/);
    assert.deepEqual(socks.seen.at(-1), { host: 'auth.onion', port: 80 });

    cfg.web.proxy = socksUrl.replace('socks5://', 'socks5://tor:wrong@');
    await assert.rejects(() => registry.execute('fetch_page', { url: 'http://auth.onion/page' }, c), /SOCKS5 代理认证失败/);
  } finally {
    await socks.close();
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => target.close(r));
  }
});
