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
