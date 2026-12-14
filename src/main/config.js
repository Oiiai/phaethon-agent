'use strict';
const fs = require('node:fs');
const path = require('node:path');

function defaults(dataDir) {
  return {
    providers: {
      active: 'ollama',
      ollama: {
        url: 'http://127.0.0.1:11434',
        model: '',
        temperature: 0.3,
        topP: 0.9,
        contextLength: 8192,
        toolStrategy: 'auto', // auto | native | prompt
      },
      llamacpp: {
        url: 'http://127.0.0.1:8080',
        model: '',
        temperature: 0.3,
        topP: 0.9,
        contextLength: 4096,
        toolStrategy: 'auto',
      },
    },
    tools: {
      web: true,
      shell: true,
    },
    web: {
      engine: 'duckduckgo', // duckduckgo | duckduckgo-onion | searxng
      searxngUrl: 'http://127.0.0.1:8888',
      proxy: '', // local Tor proxy, e.g. socks5://127.0.0.1:9050 or http://127.0.0.1:8118
      proxyAll: false, // route all web requests through proxy instead of only .onion
    },
    permissions: {
      workspace: dataDir ? path.join(dataDir, 'workspace') : '',
      commandPolicy: 'ask', // ask | allowlist | allow
      commandAllowlist: '',
    },
    agent: {
      maxIterations: 12,
      toolTimeout: 60000,
      contextChars: 32000,
      maxOutputChars: 16000,
    },
    ui: {
      theme: 'system',
      inspector: true,
    },
  };
}

function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function mergeDeep(base, patch) {
  if (!isPlain(patch)) return base;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlain(v) && isPlain(out[k])) out[k] = mergeDeep(out[k], v);
    else out[k] = v;
  }
  return out;
}

class Config {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    this.data = this.load();
  }

  load() {
    const base = defaults(this.dataDir);
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return mergeDeep(base, raw);
    } catch {
      return base;
    }
  }

  all() {
    return this.data;
  }

  update(patch) {
    this.data = mergeDeep(this.data, patch);
    this.save();
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { Config, defaults, mergeDeep };
