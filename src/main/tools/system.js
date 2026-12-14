'use strict';
const os = require('node:os');
const { ToolError } = require('../errors');

function systemTools() {
  const system_info = {
    group: 'system',
    name: 'system_info',
    description: 'Get OS, CPU, memory, runtime and workspace information.',
    parameters: { type: 'object', properties: {} },
    async handler(_args, ctx) {
      const cpus = os.cpus() || [];
      const info = {
        os: `${os.type()} ${os.release()} (${process.platform}-${os.arch()})`,
        cpus: `${cpus[0]?.model || 'unknown'} × ${cpus.length}`,
        memory: `${(os.totalmem() / 1073741824).toFixed(1)} GB total, ${(os.freemem() / 1073741824).toFixed(1)} GB free`,
        home: os.homedir(),
        workspace: ctx.workspace,
        shell: process.platform === 'win32' ? 'powershell / cmd' : 'bash',
        hostname: os.hostname(),
        uptime: `${Math.round(os.uptime() / 3600)} h`,
        node: process.version,
      };
      return { output: Object.entries(info).map(([k, v]) => `${k}: ${v}`).join('\n'), meta: info };
    },
  };

  const current_time = {
    group: 'system',
    name: 'current_time',
    description: 'Get the current date and time.',
    parameters: {
      type: 'object',
      properties: { timezone: { type: 'string', description: 'IANA timezone, e.g. Asia/Shanghai (default local)' } },
    },
    async handler(args) {
      const now = new Date();
      let formatted;
      try {
        formatted = new Intl.DateTimeFormat('zh-CN', {
          dateStyle: 'full',
          timeStyle: 'long',
          timeZone: args.timezone || undefined,
        }).format(now);
      } catch {
        throw new ToolError(`无效的时区：${args.timezone}`);
      }
      return { output: `${formatted}\nISO: ${now.toISOString()}`, meta: { iso: now.toISOString() } };
    },
  };

  const json_process = {
    group: 'system',
    name: 'json_process',
    description: 'Parse, query (dot path) or stringify JSON data.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['parse', 'query', 'stringify'] },
        data: { type: 'string', description: 'JSON text (or object for stringify)' },
        path: { type: 'string', description: 'Dot path for query, e.g. "items.0.name"' },
      },
      required: ['action'],
    },
    async handler(args) {
      if (args.action === 'parse') {
        if (typeof args.data !== 'string') throw new ToolError('parse 需要 JSON 字符串 data');
        let value;
        try {
          value = JSON.parse(args.data);
        } catch (e) {
          throw new ToolError(`JSON 解析失败：${e.message}`);
        }
        const kind = Array.isArray(value) ? `array(${value.length})` : typeof value;
        const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 40) : [];
        return {
          output: `JSON 有效，类型：${kind}${keys.length ? `\n顶层键：${keys.join(', ')}` : ''}`,
          meta: { valid: true, type: kind },
        };
      }
      if (args.action === 'query') {
        let obj = args.data;
        if (typeof obj === 'string') {
          try {
            obj = JSON.parse(obj);
          } catch (e) {
            throw new ToolError(`JSON 解析失败：${e.message}`);
          }
        }
        if (!args.path) throw new ToolError('query 需要 path');
        const parts = args.path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
        let cur = obj;
        for (const part of parts) {
          if (cur === null || typeof cur !== 'object' || !(part in cur)) {
            throw new ToolError(`路径不存在：${args.path}`);
          }
          cur = cur[part];
        }
        const out = typeof cur === 'string' ? cur : JSON.stringify(cur, null, 2);
        return { output: out.slice(0, 12000) };
      }
      if (args.action === 'stringify') {
        let value = args.data;
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch {
            /* keep as string */
          }
        }
        return { output: JSON.stringify(value, null, 2).slice(0, 12000) };
      }
      throw new ToolError('未知 action');
    },
  };

  const update_todos = {
    group: 'system',
    name: 'update_todos',
    description: 'Track task progress with a todo list shown in the UI. Use for multi-step work; mark items done as you finish them.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    async handler(args, ctx) {
      if (!Array.isArray(args.todos)) throw new ToolError('todos 必须是数组');
      const todos = args.todos.slice(0, 30).map((t, i) => ({ id: i + 1, content: String(t.content).slice(0, 200), status: t.status }));
      ctx.setTodos?.(todos);
      const done = todos.filter((t) => t.status === 'done').length;
      return { output: `进度已更新（${done}/${todos.length} 完成）`, meta: { todos } };
    },
  };

  return [system_info, current_time, json_process, update_todos];
}

module.exports = { systemTools };
