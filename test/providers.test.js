'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { OllamaProvider } = require('../src/main/providers/ollama');
const { LlamaCppProvider } = require('../src/main/providers/llamacpp');
const { ProviderHub } = require('../src/main/providers');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('Ollama provider: health, models, NDJSON streaming and tool calls', async () => {
  let lastBody = null;
  const srv = await listen((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b', size: 4000, details: { family: 'qwen2', parameter_size: '7.6B', quantization_level: 'Q4_K_M' } }] }));
      return;
    }
    if (req.url === '/api/chat') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        lastBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: '你好' }, done: false }) + '\n');
        res.write(JSON.stringify({ message: { content: '，世界' }, done: false }) + '\n');
        res.write(JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] }, done: false }) + '\n');
        res.write(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const p = new OllamaProvider({ url: srv.url });
    const health = await p.health();
    assert.equal(health.ok, true);
    const models = await p.listModels();
    assert.equal(models[0].id, 'qwen2.5:7b');
    assert.equal(models[0].parameters, '7.6B');

    const deltas = [];
    const result = await p.chat({
      model: 'qwen2.5:7b',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '读文件' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } }] },
        { role: 'tool', toolCallId: 'c1', name: 'read_file', content: 'hello' },
      ],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'd', parameters: { type: 'object', properties: {} } } }],
      options: { temperature: 0.2, topP: 0.8, contextLength: 4096 },
      onDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['你好', '，世界']);
    assert.equal(result.content, '你好，世界');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'read_file');
    assert.deepEqual(result.toolCalls[0].arguments, { path: 'a.txt' });
    assert.equal(lastBody.options.num_ctx, 4096);
    assert.equal(lastBody.options.top_p, 0.8);
    assert.equal(lastBody.tools.length, 1);
    assert.equal(lastBody.messages[2].tool_calls[0].function.name, 'read_file');
    assert.equal(lastBody.messages[3].tool_name, 'read_file');
  } finally {
    await srv.close();
  }
});

test('llama.cpp provider: SSE streaming with fragmented tool call arguments', async () => {
  let lastBody = null;
  const srv = await listen((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'local-gguf', owned_by: 'llamacpp' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        lastBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        send({ choices: [{ delta: { content: '好的' } }] });
        send({ choices: [{ delta: { content: '，执行中' } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'run_', arguments: '{"comm' } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'command', arguments: 'and":"echo hi"}' } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const p = new LlamaCppProvider({ url: srv.url });
    assert.equal((await p.health()).ok, true);
    const models = await p.listModels();
    assert.equal(models[0].id, 'local-gguf');

    const deltas = [];
    const result = await p.chat({
      model: 'local-gguf',
      messages: [{ role: 'user', content: 'run' }],
      tools: [{ type: 'function', function: { name: 'run_command', description: 'd', parameters: { type: 'object', properties: {} } } }],
      options: { temperature: 0.1, topP: 0.95 },
      onDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ['好的', '，执行中']);
    assert.equal(result.content, '好的，执行中');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].id, 'call_x');
    assert.equal(result.toolCalls[0].name, 'run_command');
    assert.deepEqual(result.toolCalls[0].arguments, { command: 'echo hi' });
    assert.equal(lastBody.tool_choice, 'auto');
    assert.equal(lastBody.stream, true);
  } finally {
    await srv.close();
  }
});

test('ProviderHub probe supports URL override and reports errors', async () => {
  const srv = await listen((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'm1' }] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  try {
    const hub = new ProviderHub({ all: () => ({ providers: { active: 'ollama', ollama: { url: 'http://127.0.0.1:1' }, llamacpp: { url: 'http://127.0.0.1:2' } } }) });
    const probe = await hub.probe('ollama', srv.url);
    assert.equal(probe.ok, true);
    assert.equal(probe.models[0].id, 'm1');
    const bad = await hub.probe('ollama', 'http://127.0.0.1:1');
    assert.equal(bad.ok, false);
    assert.match(bad.error, /无法连接/);
  } finally {
    await srv.close();
  }
});
