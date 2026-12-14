#!/usr/bin/env node
'use strict';
// Regenerates the UI icon sprite in src/renderer/index.html from IconMCP.
// Server: https://iconmcp.com/mcp (Streamable HTTP, JSON-RPC 2.0)
// Every icon except the Phaethon logo comes from IconMCP's `get_icon` tool.

const fs = require('node:fs');
const path = require('node:path');

const ENDPOINT = 'https://iconmcp.com/mcp';
const MAPPING = {
  plus: 'plus',
  settings: 'settings',
  folder: 'folder',
  file: 'file-text',
  terminal: 'terminal',
  globe: 'globe',
  cpu: 'cpu',
  list: 'list-todo',
  send: 'send',
  stop: 'stop',
  sun: 'sun',
  moon: 'moon',
  panel: 'sidebar-right',
  chevron: 'chevron-down',
  close: 'close',
  trash: 'trash',
  alert: 'warning-triangle',
  check: 'check',
  shield: 'shield',
  refresh: 'refresh',
};

async function rpc(method, params) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-03-26',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const raw = await res.text();
  const data = raw.startsWith('event:') || raw.startsWith('data:')
    ? JSON.parse(raw.split('\n').find((l) => l.startsWith('data:')).slice(5))
    : JSON.parse(raw);
  if (data.error) throw new Error(`${method}: ${data.error.message}`);
  return data.result;
}

async function getIcon(name) {
  const result = await rpc('tools/call', { name: 'get_icon', arguments: { name, format: 'svg', size: 16 } });
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (result.isError) throw new Error(`get_icon ${name}: ${text}`);
  const m = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(text);
  if (!m) throw new Error(`unexpected svg for ${name}`);
  return m[1].replace(/\s+/g, ' ').trim();
}

async function main() {
  const symbols = [];
  for (const [ours, remote] of Object.entries(MAPPING)) {
    const inner = await getIcon(remote);
    symbols.push(`      <symbol id="i-${ours}" viewBox="0 0 16 16">${inner}</symbol>`);
    console.log(`i-${ours} <- ${remote}`);
  }
  const file = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
  const html = fs.readFileSync(file, 'utf8');
  const start = html.indexOf('<svg class="sprite"');
  const end = html.indexOf('</svg>', start) + '</svg>'.length;
  if (start < 0 || end < start) throw new Error('sprite markers not found');
  const next = html.slice(0, start) + '<svg class="sprite" aria-hidden="true">\n' + symbols.join('\n') + '\n    </svg>' + html.slice(end);
  fs.writeFileSync(file, next);
  console.log(`updated ${symbols.length} icons`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
