'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PermissionDenied, AbortError } = require('./errors');

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function nearestReal(p) {
  // Resolve the longest existing ancestor to defeat symlink escapes.
  let current = p;
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

class PermissionManager {
  constructor({ getConfig, ask, ensureDir }) {
    this.getConfig = getConfig;
    this.ask = ask; // (request) => Promise<'allow'|'allow_session'|'deny'>
    this.ensureDir = ensureDir;
    this.grants = new Map(); // conversationId:sessionKey -> true
  }

  get workspaceRoot() {
    const p = this.getConfig().permissions.workspace;
    return path.resolve(p || path.join(os.homedir(), 'PhaethonWorkspace'));
  }

  isWithin(abs) {
    const root = this.workspaceRoot;
    const realRoot = nearestReal(root);
    const realTarget = nearestReal(abs);
    const rel = path.relative(realRoot, realTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  resolvePath(input, base) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('路径不能为空');
    if (input.includes('\0')) throw new Error('路径包含非法字符');
    const cleaned = expandHome(input.trim());
    if (path.isAbsolute(cleaned)) return path.normalize(cleaned);
    return path.resolve(base || this.workspaceRoot, cleaned);
  }

  async confirm(request, ctx = {}) {
    if (ctx.signal?.aborted) throw new AbortError();
    const convId = ctx.conversationId || 'default';
    if (request.sessionKey) {
      const key = `${convId}:${request.sessionKey}`;
      if (this.grants.has(key)) return true;
    }
    const decision = await this.ask(request, ctx.signal);
    if (ctx.signal?.aborted) throw new AbortError();
    if (decision === 'deny' || !decision) {
      throw new PermissionDenied(request.deniedMessage || '用户拒绝了该操作');
    }
    if (decision === 'allow_session' && request.sessionKey) {
      this.grants.set(`${convId}:${request.sessionKey}`, true);
    }
    return true;
  }

  // Returns resolved absolute path after enforcing workspace rules.
  async ensurePath(input, mode, ctx = {}, opts = {}) {
    let abs;
    try {
      abs = this.resolvePath(input, opts.base || ctx.workspace || undefined);
    } catch (e) {
      throw new PermissionDenied(e.message);
    }
    const inside = this.isWithin(abs);
    if (inside) {
      if (mode === 'delete') {
        if (!opts.skipConfirm) {
          await this.confirm(
            {
              kind: 'path',
              title: '确认删除文件',
              detail: abs,
              tool: ctx.toolName,
              sessionable: false,
              deniedMessage: '用户拒绝了删除操作',
            },
            ctx
          );
        }
      }
      return abs;
    }
    if (opts.skipConfirm) {
      const err = new Error('outside');
      err.outside = true;
      throw err;
    }
    const label =
      mode === 'delete'
        ? '删除工作区外的文件'
        : mode === 'write'
          ? '修改工作区外的文件'
          : '读取工作区外的文件';
    await this.confirm(
      {
        kind: 'path',
        title: label,
        detail: abs,
        hint: `当前工作区：${this.workspaceRoot}`,
        tool: ctx.toolName,
        sessionable: false,
        deniedMessage: '用户拒绝了工作区外的访问',
      },
      ctx
    );
    return abs;
  }

  async ensureCommand(command, ctx = {}) {
    const cfg = this.getConfig().permissions;
    if (cfg.commandPolicy === 'allow') return true;
    if (cfg.commandPolicy === 'allowlist') {
      const lines = String(cfg.commandAllowlist || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const line of lines) {
        try {
          if (new RegExp(line).test(command)) return true;
        } catch {
          /* ignore invalid rule */
        }
      }
    }
    await this.confirm(
      {
        kind: 'command',
        title: '确认执行命令',
        detail: command,
        hint: `工作目录：${ctx.workspace}`,
        tool: ctx.toolName,
        sessionKey: cfg.commandPolicy === 'ask' ? 'commands' : null,
        sessionLabel: '本会话允许命令执行',
        deniedMessage: '用户拒绝了命令执行',
      },
      ctx
    );
    return true;
  }

  async ensureTool(tool, args, ctx = {}) {
    if (!tool.confirm) return;
    const info = typeof tool.confirm === 'function' ? tool.confirm(args) : { title: `确认执行 ${tool.name}` };
    if (!info) return;
    await this.confirm(
      {
        kind: 'tool',
        title: info.title || `确认执行 ${tool.name}`,
        detail: info.detail || '',
        hint: info.hint || '',
        tool: tool.name,
        sessionable: false,
        deniedMessage: '用户拒绝了该操作',
      },
      ctx
    );
  }
}

module.exports = { PermissionManager };
