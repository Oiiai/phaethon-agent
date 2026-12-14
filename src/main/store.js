'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

class Store {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'conversations');
    fs.mkdirSync(this.dir, { recursive: true });
    this.indexFile = path.join(this.dir, 'index.json');
    this.index = this.readIndex();
  }

  readIndex() {
    try {
      const data = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  writeIndex() {
    writeAtomic(this.indexFile, JSON.stringify(this.index, null, 2));
  }

  convFile(id) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid conversation id');
    return path.join(this.dir, `${id}.json`);
  }

  list() {
    return this.index
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  create(title) {
    const now = Date.now();
    const conv = {
      id: crypto.randomUUID(),
      title: title || '新任务',
      createdAt: now,
      updatedAt: now,
      messages: [],
      todos: [],
    };
    fs.writeFileSync(this.convFile(conv.id), JSON.stringify(conv, null, 2));
    this.index.push({ id: conv.id, title: conv.title, createdAt: now, updatedAt: now });
    this.writeIndex();
    return conv;
  }

  get(id) {
    try {
      const conv = JSON.parse(fs.readFileSync(this.convFile(id), 'utf8'));
      if (!Array.isArray(conv.messages)) conv.messages = [];
      if (!Array.isArray(conv.todos)) conv.todos = [];
      return conv;
    } catch {
      return null;
    }
  }

  save(conv) {
    conv.updatedAt = Date.now();
    writeAtomic(this.convFile(conv.id), JSON.stringify(conv, null, 2));
    const meta = this.index.find((c) => c.id === conv.id);
    if (meta) {
      meta.title = conv.title;
      meta.updatedAt = conv.updatedAt;
    } else {
      this.index.push({
        id: conv.id,
        title: conv.title,
        createdAt: conv.createdAt || conv.updatedAt,
        updatedAt: conv.updatedAt,
      });
    }
    this.writeIndex();
  }

  rename(id, title) {
    const conv = this.get(id);
    if (!conv) return null;
    conv.title = String(title || '').trim().slice(0, 80) || '新任务';
    this.save(conv);
    return conv;
  }

  remove(id) {
    try {
      fs.unlinkSync(this.convFile(id));
    } catch {
      /* already gone */
    }
    this.index = this.index.filter((c) => c.id !== id);
    this.writeIndex();
  }
}

module.exports = { Store };
