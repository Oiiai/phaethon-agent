'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { ToolError } = require('../errors');

const MAX_BUFFER = 300000;

function truncateMiddle(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [已截断 ${text.length - max} 个字符] …\n${text.slice(-tail)}`;
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already exited */
      }
    }, 600).unref();
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

class ShellManager {
  constructor() {
    this.procs = new Map();
    this.seq = 0;
  }

  resolveShell(shell, platform = process.platform) {
    const isWin = platform === 'win32';
    const name = shell || (isWin ? 'powershell' : 'bash');
    if (isWin) {
      if (name === 'cmd') return { name, file: 'cmd.exe', args: (cmd) => ['/d', '/s', '/c', `chcp 65001>nul & ${cmd}`] };
      if (name === 'powershell' || name === 'pwsh') {
        return {
          name,
          file: 'powershell.exe',
          args: (cmd) =>
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
              `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${cmd}`],
        };
      }
      if (name === 'bash') return { name, file: 'bash.exe', args: (cmd) => ['-c', cmd] };
      return { name: 'powershell', file: 'powershell.exe', args: (cmd) => ['-NoProfile', '-NonInteractive', '-Command', cmd] };
    }
    if (name === 'sh') return { name, file: '/bin/sh', args: (cmd) => ['-c', cmd] };
    if (name === 'zsh') return { name, file: '/bin/zsh', args: (cmd) => ['-c', cmd] };
    if (name === 'bash') {
      const file = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
      return { name, file, args: (cmd) => ['-c', cmd] };
    }
    return { name: 'bash', file: '/bin/bash', args: (cmd) => ['-c', cmd] };
  }

  spawnProcess({ command, shell, cwd, background, ctx }) {
    const sh = this.resolveShell(shell);
    const id = `proc_${++this.seq}`;
    const isWin = process.platform === 'win32';
    const child = spawn(sh.file, sh.args(command), {
      cwd,
      env: { ...process.env, ...(isWin ? {} : { TERM: 'dumb' }) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWin,
    });
    const rec = {
      id,
      pid: child.pid,
      command,
      shell: sh.name,
      cwd,
      background: !!background,
      startedAt: Date.now(),
      endedAt: 0,
      status: 'running',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      child,
      error: null,
    };
    this.procs.set(id, rec);
    // Keep process table small.
    if (this.procs.size > 40) {
      for (const [key, p] of this.procs) {
        if (p.status !== 'running' && this.procs.size > 30) this.procs.delete(key);
      }
    }
    const append = (stream, chunk) => {
      const text = chunk.toString('utf8');
      const key = stream === 'stderr' ? 'stderr' : 'stdout';
      if (rec[key].length < MAX_BUFFER) {
        rec[key] += text.slice(0, MAX_BUFFER - rec[key].length);
        if (rec[key].length >= MAX_BUFFER) rec.truncated = true;
      } else rec.truncated = true;
      try {
        ctx.onOutput?.({ stream, chunk: text, processId: id });
      } catch {
        /* UI listener failure must not break the tool */
      }
    };
    child.stdout.on('data', (d) => append('stdout', d));
    child.stderr.on('data', (d) => append('stderr', d));
    const exited = new Promise((resolve) => {
      child.on('error', (err) => {
        rec.error = err.message;
        rec.status = 'failed';
        rec.endedAt = Date.now();
        resolve(rec);
      });
      child.on('close', (code, signal) => {
        rec.status = 'exited';
        rec.exitCode = code;
        rec.signal = signal;
        rec.endedAt = Date.now();
        resolve(rec);
      });
    });
    rec.exited = exited;
    return rec;
  }

  formatResult(rec, maxChars) {
    const parts = [];
    if (rec.error) parts.push(`启动失败：${rec.error}`);
    parts.push(`exit code: ${rec.exitCode === null ? 'null' : rec.exitCode}${rec.signal ? ` (signal ${rec.signal})` : ''}`);
    if (rec.stdout.trim()) parts.push(`stdout:\n${truncateMiddle(rec.stdout.trimEnd(), maxChars)}`);
    if (rec.stderr.trim()) parts.push(`stderr:\n${truncateMiddle(rec.stderr.trimEnd(), Math.floor(maxChars / 2))}`);
    if (rec.truncated) parts.push('[输出过长，已截断]');
    return parts.join('\n');
  }

  kill(id) {
    const rec = this.procs.get(id);
    if (!rec) return null;
    if (rec.status === 'running') killTree(rec.child);
    return rec;
  }

  activeForConversation() {
    return [...this.procs.values()].filter((p) => p.status === 'running');
  }
}

function shellTools(pm, shellManager) {
  const run_command = {
    group: 'shell',
    name: 'run_command',
    description: 'Run a shell command in the workspace. Returns exit code, stdout and stderr. Use background=true for long-running processes.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to execute' },
        cwd: { type: 'string', description: 'Working directory (default workspace)' },
        shell: { type: 'string', enum: ['bash', 'sh', 'zsh', 'powershell', 'cmd'], description: 'Shell to use. Defaults: bash on Linux/macOS, powershell on Windows' },
        timeout: { type: 'integer', description: 'Timeout in milliseconds (default 60000, max 600000)' },
        background: { type: 'boolean', description: 'Start and return immediately with a process id' },
      },
      required: ['command'],
    },
    timeout: (args) => (args.timeout ? Math.min(600000, Math.max(1000, args.timeout)) : 0),
    async handler(args, ctx) {
      await pm.ensureCommand(args.command, ctx);
      let cwd = ctx.workspace;
      if (args.cwd) {
        cwd = await pm.ensurePath(args.cwd, 'read', ctx);
      }
      try {
        if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
      } catch {
        throw new ToolError(`工作目录不存在：${args.cwd || cwd}`);
      }
      const rec = shellManager.spawnProcess({
        command: args.command,
        shell: args.shell,
        cwd,
        background: !!args.background,
        ctx,
      });
      if (args.background) {
        // Ensure cancellation of the run terminates background process too.
        ctx.onCleanup?.(() => shellManager.kill(rec.id));
        return {
          output: `已在后台启动：${rec.id} (pid ${rec.pid})。用 manage_process 查看输出或终止。`,
          meta: { processId: rec.id, pid: rec.pid },
        };
      }
      const onAbort = () => {
        if (rec.status === 'running') killTree(rec.child);
      };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      const finished = await rec.exited;
      ctx.signal?.removeEventListener('abort', onAbort);
      if (ctx.signal?.aborted) throw new ToolError('命令已终止');
      const maxChars = ctx.maxOutputChars || 16000;
      return {
        output: shellManager.formatResult(finished, maxChars),
        meta: { exitCode: finished.exitCode, processId: rec.id },
        isError: finished.exitCode !== 0 || !!finished.error,
      };
    },
  };

  const manage_process = {
    group: 'shell',
    name: 'manage_process',
    description: 'Inspect or stop background processes started by run_command.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'output', 'kill'] },
        id: { type: 'string', description: 'Process id, e.g. proc_1 (for output/kill)' },
      },
      required: ['action'],
    },
    async handler(args, ctx) {
      if (args.action === 'list') {
        const all = [...shellManager.procs.values()].slice(-20);
        if (!all.length) return { output: '没有由本应用启动的进程' };
        const lines = all.map(
          (p) =>
            `${p.id}  pid=${p.pid}  ${p.status}${p.exitCode !== null ? `(exit ${p.exitCode})` : ''}  ${p.command.slice(0, 80)}`
        );
        return { output: lines.join('\n') };
      }
      if (!args.id) throw new ToolError('需要提供进程 id');
      const rec = shellManager.procs.get(args.id);
      if (!rec) throw new ToolError(`未找到进程 ${args.id}`);
      if (args.action === 'output') {
        const head = `${rec.id} [${rec.status}${rec.exitCode !== null ? `, exit ${rec.exitCode}` : ''}]\n`;
        const out = `${head}${truncateMiddle(`${rec.stdout}${rec.stderr ? `\n[stderr]\n${rec.stderr}` : ''}` || '(无输出)', 12000)}`;
        return { output: out, meta: { status: rec.status, exitCode: rec.exitCode } };
      }
      if (args.action === 'kill') {
        if (rec.status !== 'running') return { output: `进程 ${rec.id} 已结束（exit ${rec.exitCode}）` };
        shellManager.kill(rec.id);
        return { output: `已终止进程 ${rec.id}` };
      }
      throw new ToolError('未知 action');
    },
  };

  return [run_command, manage_process];
}

module.exports = { shellTools, ShellManager, truncateMiddle };
