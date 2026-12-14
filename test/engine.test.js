'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config } = require('../src/main/config');
const { Store } = require('../src/main/store');
const { ProviderHub } = require('../src/main/providers');
const { PermissionManager } = require('../src/main/permissions');
const { createRegistry, ShellManager } = require('../src/main/tools');
const { AgentEngine } = require('../src/main/agent/engine');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(r);
        }),
      });
    });
  });
}

function ollamaStream(res, { chunks = [], toolCalls = [] }) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  for (const c of chunks) res.write(JSON.stringify({ message: { content: c }, done: false }) + '\n');
  if (toolCalls.length) {
    res.write(
      JSON.stringify({
        message: { content: '', tool_calls: toolCalls.map((tc) => ({ function: { name: tc.name, arguments: tc.arguments } })) },
        done: false,
      }) + '\n'
    );
  }
  res.write(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
  res.end();
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
  });
}

async function setup(serverUrl, { decision = 'allow', toolStrategy = 'auto', maxIterations = 6 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phaethon-engine-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const config = new Config(dir);
  config.update({
    providers: {
      active: 'ollama',
      ollama: { url: serverUrl, model: 'mock-model', toolStrategy, temperature: 0.1, topP: 0.9, contextLength: 4096 },
    },
    permissions: { workspace: ws, commandPolicy: 'ask', commandAllowlist: '' },
    agent: { maxIterations, toolTimeout: 8000, contextChars: 32000, maxOutputChars: 8000 },
  });
  const store = new Store(dir);
  const conv = store.create();
  const hub = new ProviderHub(config);
  const asks = [];
  const decisionRef = { value: decision };
  const pm = new PermissionManager({
    getConfig: () => config.all(),
    ask: async (req) => {
      asks.push(req);
      return typeof decisionRef.value === 'function' ? decisionRef.value(req) : decisionRef.value;
    },
  });
  const shellManager = new ShellManager();
  const registry = createRegistry({ pm, config: () => config.all(), shellManager });
  const events = [];
  let endResolver = null;
  const ended = new Promise((resolve) => (endResolver = resolve));
  const engine = new AgentEngine({
    config,
    store,
    hub,
    registry,
    permissions: pm,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === 'run:end' && ev.conversationId === conv.id) endResolver(ev);
    },
  });
  return { dir, ws, config, store, conv, asks, decisionRef, shellManager, registry, engine, events, ended };
}

test('Agent engine runs a multi-step native tool loop and persists the transcript', async () => {
  const requests = [];
  const srv = await startServer(async (req, res) => {
    if (req.url === '/api/chat') {
      const body = await readBody(req);
      requests.push(body);
      if (requests.length === 1) {
        ollamaStream(res, {
          chunks: ['我先创建文件。'],
          toolCalls: [{ name: 'create_file', arguments: { path: 'hello.txt', content: 'hello world\n' } }],
        });
      } else if (requests.length === 2) {
        // Model must have received the tool result and native tool specs.
        ollamaStream(res, { toolCalls: [{ name: 'run_command', arguments: { command: 'echo ok' } }] });
      } else {
        ollamaStream(res, { chunks: ['全部', '完成。'] });
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const env = await setup(srv.url);
    await env.engine.start({ conversationId: env.conv.id, text: '创建 hello.txt 并运行 echo ok' });
    const end = await env.ended;
    assert.equal(end.status, 'done');

    assert.ok(fs.existsSync(path.join(env.ws, 'hello.txt')));
    assert.equal(fs.readFileSync(path.join(env.ws, 'hello.txt'), 'utf8'), 'hello world\n');
    assert.equal(requests.length, 3);
    assert.ok(requests[0].tools.length > 10);
    assert.equal(requests[0].messages[0].role, 'system');
    // Protocol prompt must not bloat native mode
    assert.ok(!requests[0].messages[0].content.includes('<tool_call>'));
    assert.ok(requests[0].messages[0].content.length < 500);
    // Second request carries tool result
    const toolMsg = requests[1].messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg.content.includes('已创建 hello.txt'));
    assert.equal(toolMsg.tool_name, 'create_file');

    // Command permission was requested
    assert.equal(env.asks.length, 1);
    assert.equal(env.asks[0].kind, 'command');
    assert.equal(env.asks[0].detail, 'echo ok');

    const toolEnds = env.events.filter((e) => e.type === 'tool:end');
    assert.equal(toolEnds.length, 2);
    assert.ok(toolEnds.every((e) => e.ok));
    const deltaText = env.events.filter((e) => e.type === 'assistant:delta').map((e) => e.delta).join('');
    assert.ok(deltaText.includes('我先创建文件。'));
    assert.ok(deltaText.includes('全部完成。'));

    // Persisted conversation is consistent
    const saved = env.store.get(env.conv.id);
    assert.equal(saved.messages[0].role, 'user');
    assert.equal(saved.messages[1].role, 'assistant');
    assert.equal(saved.messages[1].toolCalls.length, 1);
    assert.equal(saved.messages[2].role, 'tool');
    assert.equal(saved.messages[2].toolCallId, saved.messages[1].toolCalls[0].id);
    assert.ok(saved.messages[3].toolCalls[0].name === 'run_command');
    assert.equal(saved.messages[5].content, '全部完成。');
    assert.ok(saved.title.startsWith('创建 hello.txt'));
  } finally {
    await srv.close();
  }
});

test('Agent engine falls back to prompt-protocol mode when model rejects native tools', async () => {
  const requests = [];
  const srv = await startServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await readBody(req);
    requests.push(body);
    if (body.tools) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'registry.ollama.ai/library/mock does not support tools' }));
      return;
    }
    if (requests.length === 2) {
      ollamaStream(res, {
        chunks: ['<tool_call>{"name":"create_file","arguments":{"path":"fallback.txt","content":"ok"}}', '</tool_call>'],
      });
    } else {
      ollamaStream(res, { chunks: ['已通过兼容模式完成。'] });
    }
  });
  try {
    const env = await setup(srv.url, { toolStrategy: 'auto' });
    await env.engine.start({ conversationId: env.conv.id, text: '兼容模式创建文件' });
    const end = await env.ended;
    assert.equal(end.status, 'done');
    assert.equal(requests.length, 3);
    assert.ok(requests[0].tools);
    assert.equal(requests[1].tools, undefined);
    assert.ok(requests[1].messages[0].content.includes('<tool_call>'));
    assert.ok(requests[1].messages[0].content.includes('create_file('));
    assert.ok(fs.existsSync(path.join(env.ws, 'fallback.txt')));
    // The tool call tags must not leak into the stored assistant prose
    const saved = env.store.get(env.conv.id);
    const firstAssistant = saved.messages.find((m) => m.role === 'assistant');
    assert.equal(firstAssistant.content, '');
    assert.equal(firstAssistant.toolCalls[0].name, 'create_file');
    assert.equal(saved.messages[saved.messages.length - 1].content, '已通过兼容模式完成。');
    // Prompt-mode tool result is fed back as user message text
    assert.ok(requests[2].messages.some((m) => m.role === 'user' && m.content.includes('<tool_result name="create_file"')));

    // A second run must remember that this model needs prompt mode.
    env.ended = new Promise((resolve) => {
      // rebind resolver by wrapping events
    });
    const end2Promise = new Promise((resolve) => {
      const prevEmit = env.engine.emit;
      env.engine.emit = (ev) => {
        prevEmit(ev);
        if (ev.type === 'run:end') resolve(ev);
      };
    });
    await env.engine.start({ conversationId: env.conv.id, text: '再回答一次' });
    const end2 = await end2Promise;
    assert.equal(end2.status, 'done');
    assert.equal(requests.length, 4);
    assert.equal(requests[3].tools, undefined);
  } finally {
    await srv.close();
  }
});

test('Agent engine recovers from denied permissions and invalid tool calls', async () => {
  let count = 0;
  const requests = [];
  const srv = await startServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await readBody(req);
    requests.push(body);
    count++;
    if (count === 1) {
      ollamaStream(res, { toolCalls: [{ name: 'run_command', arguments: { command: 'touch nope.txt' } }] });
    } else if (count === 2) {
      ollamaStream(res, { toolCalls: [{ name: 'does_not_exist', arguments: { x: 1 } }] });
    } else if (count === 3) {
      ollamaStream(res, { toolCalls: [{ name: 'read_file', arguments: {} }] });
    } else {
      ollamaStream(res, { chunks: ['权限被拒且工具无效，我停止操作。'] });
    }
  });
  try {
    const env = await setup(srv.url, { decision: 'deny' });
    await env.engine.start({ conversationId: env.conv.id, text: '尝试一些操作' });
    const end = await env.ended;
    assert.equal(end.status, 'done');
    assert.equal(requests.length, 4);
    assert.ok(!fs.existsSync(path.join(env.ws, 'nope.txt')));
    const saved = env.store.get(env.conv.id);
    const toolMsgs = saved.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 3);
    assert.ok(toolMsgs.every((m) => m.isError));
    assert.match(toolMsgs[0].content, /拒绝/);
    assert.match(toolMsgs[1].content, /未知工具/);
    assert.match(toolMsgs[2].content, /缺少必填参数/);
    const toolEnds = env.events.filter((e) => e.type === 'tool:end');
    assert.equal(toolEnds.length, 3);
    assert.ok(toolEnds.every((e) => !e.ok));
    assert.equal(saved.messages[saved.messages.length - 1].content, '权限被拒且工具无效，我停止操作。');
  } finally {
    await srv.close();
  }
});

test('Agent engine blocks repeated identical tool calls', async () => {
  let count = 0;
  const srv = await startServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      res.end();
      return;
    }
    await readBody(req);
    count++;
    if (count <= 3) {
      ollamaStream(res, { toolCalls: [{ name: 'current_time', arguments: {} }] });
    } else {
      ollamaStream(res, { chunks: ['重复调用已阻止，直接回答。'] });
    }
  });
  try {
    const env = await setup(srv.url);
    await env.engine.start({ conversationId: env.conv.id, text: '一直问时间' });
    const end = await env.ended;
    assert.equal(end.status, 'done');
    const ends = env.events.filter((e) => e.type === 'tool:end');
    assert.equal(ends.length, 3);
    assert.equal(ends[0].ok, true);
    assert.equal(ends[1].ok, true);
    assert.equal(ends[2].ok, false);
    assert.equal(ends[2].meta.blocked, 'repeat');
  } finally {
    await srv.close();
  }
});

test('Agent engine cancels a streaming run and keeps partial output', async () => {
  const srv = await startServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      res.end();
      return;
    }
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { content: '正在分析' }, done: false }) + '\n');
    // Keep streaming slowly until aborted.
    const timer = setInterval(() => {
      res.write(JSON.stringify({ message: { content: '…' }, done: false }) + '\n');
    }, 150);
    const stop = () => clearInterval(timer);
    res.on('close', stop);
    req.on('close', stop);
    res.on('error', stop);
  });
  try {
    const env = await setup(srv.url);
    const started = env.engine.start({ conversationId: env.conv.id, text: '长任务' });
    await started;
    await new Promise((resolve) => {
      const check = () => {
        if (env.events.some((e) => e.type === 'assistant:delta')) resolve();
        else setTimeout(check, 30);
      };
      check();
    });
    assert.equal(env.engine.cancel(env.conv.id), true);
    const end = await env.ended;
    assert.equal(end.status, 'cancelled');
    const saved = env.store.get(env.conv.id);
    const last = saved.messages[saved.messages.length - 1];
    assert.equal(last.role, 'assistant');
    assert.equal(last.cancelled, true);
    assert.ok(last.content.startsWith('正在分析'));
    assert.ok(env.events.some((e) => e.type === 'assistant:done' && e.message.cancelled));
  } finally {
    await srv.close();
  }
});

test('Agent engine enforces max iterations', async () => {
  const srv = await startServer(async (req, res) => {
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      res.end();
      return;
    }
    await readBody(req);
    ollamaStream(res, { toolCalls: [{ name: 'list_dir', arguments: {} }] });
  });
  try {
    const env = await setup(srv.url, { maxIterations: 2 });
    await env.engine.start({ conversationId: env.conv.id, text: '一直列目录' });
    const end = await env.ended;
    assert.equal(end.status, 'limit');
    const saved = env.store.get(env.conv.id);
    assert.ok(saved.messages[saved.messages.length - 1].notice);
  } finally {
    await srv.close();
  }
});

test('Agent engine reports connection errors cleanly', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(500);
    res.end();
  });
  const url = srv.url;
  await srv.close();
  const env = await setup(url);
  await env.engine.start({ conversationId: env.conv.id, text: '你好' });
  const end = await env.ended;
  assert.equal(end.status, 'error');
  assert.match(end.error, /无法连接本地模型服务/);
  assert.ok(end.hint.includes(url));
  // User message is still saved
  const saved = env.store.get(env.conv.id);
  assert.equal(saved.messages.length, 1);
});
