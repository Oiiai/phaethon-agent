'use strict';
// Tiny scripted Ollama-compatible server for UI demos and screenshots.
const http = require('node:http');
const port = Number(process.env.MOCK_PORT || 11435);

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function send(res, chunks, toolCalls, delay = 14) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  let i = 0;
  const next = () => {
    if (i < chunks.length) {
      res.write(JSON.stringify({ message: { content: chunks[i++] }, done: false }) + '\n');
      setTimeout(next, delay);
      return;
    }
    if (toolCalls && toolCalls.length) {
      res.write(JSON.stringify({ message: { content: '', tool_calls: toolCalls.map((t) => ({ function: { name: t.name, arguments: t.arguments } })) }, done: false }) + '\n');
    }
    res.write(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
    res.end();
  };
  next();
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/api/tags' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      models: [
        { name: 'qwen2.5:7b', size: 4700000000, details: { family: 'qwen2', parameter_size: '7.6B', quantization_level: 'Q4_K_M' } },
        { name: 'llama3.2:3b', size: 2100000000, details: { family: 'llama', parameter_size: '3.2B', quantization_level: 'Q4_K_M' } },
      ],
    }));
    return;
  }
  if (req.url === '/api/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const msgs = body.messages || [];
    const toolMsgs = msgs.filter((m) => m.role === 'tool');
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    if (!msgs.some((m) => m.role === 'user' && m.content.includes('你好'))) {
      if (toolMsgs.length === 0) {
        send(res, ['我先在工作区', '创建 notes.txt，', '然后列出目录验证。'], [
          { name: 'create_file', arguments: { path: 'notes.txt', content: 'Phaethon demo notes\n- local agent\n- no cloud\n' } },
        ]);
        return;
      }
      if (toolMsgs.length === 1) {
        send(res, [], [
          { name: 'update_todos', arguments: { todos: [
            { content: '创建 notes.txt', status: 'done' },
            { content: '检查工作区文件列表', status: 'in_progress' },
            { content: '汇总结果', status: 'pending' },
          ] } },
        ]);
        return;
      }
      if (toolMsgs.length === 2) {
        send(res, ['文件已写入。', '接下来查看目录内容。'], [
          { name: 'run_command', arguments: { command: 'ls -la && cat notes.txt' } },
        ]);
        return;
      }
      if (toolMsgs.length === 3) {
        send(res, [], [
          { name: 'update_todos', arguments: { todos: [
            { content: '创建 notes.txt', status: 'done' },
            { content: '检查工作区文件列表', status: 'done' },
            { content: '汇总结果', status: 'done' },
          ] } },
        ]);
        return;
      }
      send(res, ['已完成：在工作区创建了 `notes.txt`，并确认目录内容正常。\n\n', '- 文件已写入 3 行内容\n', '- 命令退出码为 0\n', '- 所有步骤均已完成']);
      return;
    }
    send(res, ['你好。', '我是运行在本机的 Phaethon Agent，', '可以帮你读写文件、执行命令和检索网页。']);
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock ollama listening on http://127.0.0.1:${port}`);
});
