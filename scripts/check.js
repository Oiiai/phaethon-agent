'use strict';
// Lightweight pre-flight check: verifies required files, valid JSON and JS syntax.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const required = [
  'package.json',
  'README.md',
  'DESIGN.md',
  'src/main/main.js',
  'src/main/preload.js',
  'src/main/config.js',
  'src/main/store.js',
  'src/main/permissions.js',
  'src/main/providers/index.js',
  'src/main/providers/ollama.js',
  'src/main/providers/llamacpp.js',
  'src/main/agent/engine.js',
  'src/main/agent/prompts.js',
  'src/main/agent/toolcall.js',
  'src/main/tools/index.js',
  'src/main/tools/files.js',
  'src/main/tools/shell.js',
  'src/main/tools/web.js',
  'src/main/tools/net.js',
  'src/main/tools/system.js',
  'src/renderer/index.html',
  'src/renderer/styles.css',
  'src/renderer/app.js',
  'src/renderer/markdown.js',
  'src/renderer/assets/fonts/mona-400.woff2',
  'src/renderer/assets/fonts/oswald-300.woff2',
  'src/renderer/assets/fonts/jetbrains-400.woff2',
];
let failed = false;
for (const rel of required) {
  if (!fs.existsSync(path.join(root, rel))) {
    console.error('missing:', rel);
    failed = true;
  }
}
try {
  JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
} catch (e) {
  console.error('invalid package.json:', e.message);
  failed = true;
}
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) {
      try {
        execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
      } catch (e) {
        console.error('syntax error:', path.relative(root, full), String(e.stderr || e.message));
        failed = true;
      }
    }
  }
}
walk(path.join(root, 'src'));
if (failed) process.exit(1);
console.log(`check passed: ${required.length} files present, JS syntax ok`);
