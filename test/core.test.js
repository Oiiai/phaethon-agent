'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, defaults } = require('../src/main/config');
const { Store } = require('../src/main/store');
const { PermissionManager } = require('../src/main/permissions');
const { parseToolCalls } = require('../src/main/agent/toolcall');
const { makeCallId } = require('../src/main/providers/base');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phaethon-test-'));
}

test('Config persists updates and merges defaults', () => {
  const dir = tmpDir();
  const cfg = new Config(dir);
  assert.equal(cfg.all().providers.ollama.url, 'http://127.0.0.1:11434');
  cfg.update({ providers: { ollama: { model: 'qwen2.5:7b', temperature: 0.1 } }, ui: { theme: 'dark' } });
  const cfg2 = new Config(dir);
  assert.equal(cfg2.all().providers.ollama.model, 'qwen2.5:7b');
  assert.equal(cfg2.all().providers.ollama.temperature, 0.1);
  assert.equal(cfg2.all().providers.ollama.topP, 0.9);
  assert.equal(cfg2.all().ui.theme, 'dark');
});

test('Store creates, updates, renames and removes conversations', () => {
  const dir = tmpDir();
  const store = new Store(dir);
  const conv = store.create();
  assert.equal(store.list().length, 1);
  conv.messages.push({ role: 'user', content: 'hi' });
  conv.title = '测试';
  store.save(conv);
  assert.equal(store.get(conv.id).messages.length, 1);
  store.rename(conv.id, '新标题');
  assert.equal(store.list()[0].title, '新标题');
  store.remove(conv.id);
  assert.equal(store.list().length, 0);
  assert.equal(store.get(conv.id), null);
  const reloaded = new Store(dir);
  assert.equal(reloaded.list().length, 0);
});

test('PermissionManager blocks traversal and asks for outside/delete/commands', async () => {
  const dir = tmpDir();
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const outsideDir = path.join(dir, 'outside');
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
  const cfg = defaults(dir);
  cfg.permissions.workspace = ws;
  cfg.permissions.commandPolicy = 'ask';
  const asks = [];
  let decision = 'deny';
  const pm = new PermissionManager({
    getConfig: () => cfg,
    ask: async (req) => {
      asks.push(req);
      return decision;
    },
  });

  const inside = await pm.ensurePath('a.txt', 'write', { conversationId: 'c1' });
  assert.equal(inside, path.join(ws, 'a.txt'));
  assert.equal(asks.length, 0);

  // '..' traversal resolves outside and must ask
  await assert.rejects(() => pm.ensurePath('../outside/secret.txt', 'read', { conversationId: 'c1' }), /拒绝/);
  assert.equal(asks.length, 1);
  assert.match(asks[0].title, /工作区外/);

  // symlink escape must also be treated as outside
  fs.symlinkSync(outsideDir, path.join(ws, 'link'));
  decision = 'allow';
  await pm.ensurePath('link/secret.txt', 'read', { conversationId: 'c1' });
  assert.equal(asks.length, 2);

  // delete always asks
  decision = 'allow';
  await pm.ensurePath('a.txt', 'delete', { conversationId: 'c1' });
  assert.equal(asks.length, 3);
  assert.match(asks[2].title, /删除/);

  // command policy: ask, allow_session grant per conversation
  decision = 'allow_session';
  await pm.ensureCommand('echo hi', { conversationId: 'c1', workspace: ws, toolName: 'run_command' });
  await pm.ensureCommand('ls', { conversationId: 'c1', workspace: ws, toolName: 'run_command' });
  assert.equal(asks.length, 4);
  // another conversation still asks
  decision = 'allow';
  await pm.ensureCommand('ls', { conversationId: 'c2', workspace: ws, toolName: 'run_command' });
  assert.equal(asks.length, 5);

  // allowlist
  cfg.permissions.commandPolicy = 'allowlist';
  cfg.permissions.commandAllowlist = '^git status$\n^npm test$';
  await pm.ensureCommand('npm test', { conversationId: 'c1', workspace: ws });
  assert.equal(asks.length, 5);
  decision = 'deny';
  await assert.rejects(() => pm.ensureCommand('rm -rf /', { conversationId: 'c1', workspace: ws }), /拒绝/);

  // invalid path characters
  await assert.rejects(() => pm.ensurePath('a\u0000b', 'read', {}), /非法字符/);
});

test('parseToolCalls handles tags, fences, unclosed tags and JSON arrays', () => {
  const r1 = parseToolCalls('先看看目录\n<tool_call>{"name":"list_dir","arguments":{"path":"."}}</tool_call>', makeCallId);
  assert.equal(r1.calls.length, 1);
  assert.equal(r1.calls[0].name, 'list_dir');
  assert.deepEqual(r1.calls[0].arguments, { path: '.' });
  assert.equal(r1.text, '先看看目录');

  const r2 = parseToolCalls('```json\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```', makeCallId);
  assert.equal(r2.calls.length, 1);
  assert.equal(r2.calls[0].arguments.path, 'a.txt');
  assert.equal(r2.text, '');

  const r3 = parseToolCalls('<tool_call>{"name":"current_time","arguments":{}}', makeCallId);
  assert.equal(r3.calls.length, 1);
  assert.equal(r3.calls[0].name, 'current_time');

  const r4 = parseToolCalls(
    'x<tool_call>{"name":"a","arguments":{"x":"}"}}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>',
    makeCallId
  );
  assert.equal(r4.calls.length, 2);
  assert.deepEqual(r4.calls[0].arguments, { x: '}' });

  const r5 = parseToolCalls('普通回答，没有工具调用。', makeCallId);
  assert.equal(r5.calls.length, 0);
  assert.equal(r5.text, '普通回答，没有工具调用。');
});
