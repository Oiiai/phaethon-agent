'use strict';
const { ToolError, AbortError } = require('../errors');

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  return typeof v;
}

function matchesType(v, expected) {
  const actual = typeOf(v);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer';
  if (expected === 'object') return actual === 'object';
  return actual === expected;
}

function validateValue(value, schema, where) {
  if (!schema) return;
  if (schema.type && !matchesType(value, schema.type)) {
    throw new ToolError(`参数 ${where} 应为 ${schema.type}，收到 ${typeOf(value)}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new ToolError(`参数 ${where} 只能是：${schema.enum.join(', ')}`);
  }
  if (schema.type === 'object' && schema.properties) {
    const props = schema.properties;
    for (const key of schema.required || []) {
      if (value[key] === undefined || value[key] === null) {
        throw new ToolError(`缺少必填参数 ${where === 'arguments' ? key : `${where}.${key}`}`);
      }
    }
    for (const [key, v] of Object.entries(value)) {
      if (!(key in props)) {
        throw new ToolError(`未知参数 ${key}`);
      }
      if (v === undefined) continue;
      validateValue(v, props[key], where === 'arguments' ? key : `${where}.${key}`);
    }
  }
  if (schema.type === 'array' && schema.items) {
    value.forEach((item, i) => validateValue(item, schema.items, `${where}[${i}]`));
  }
}

class ToolRegistry {
  constructor() {
    this.tools = new Map();
  }

  register(tool) {
    if (!tool || !tool.name || typeof tool.handler !== 'function') {
      throw new Error('Invalid tool definition');
    }
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, {
      group: 'system',
      description: '',
      parameters: { type: 'object', properties: {}, required: [] },
      timeout: 0,
      enabled: () => true,
      ...tool,
    });
    return this;
  }

  get(name) {
    return this.tools.get(name);
  }

  active() {
    return [...this.tools.values()].filter((t) => t.enabled());
  }

  specs() {
    return this.active().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  validate(name, args) {
    const tool = this.tools.get(name);
    if (!tool) {
      const known = this.active()
        .map((t) => t.name)
        .join(', ');
      throw new ToolError(`未知工具 "${name}"。可用工具：${known}`);
    }
    if (!tool.enabled()) throw new ToolError(`工具 ${name} 当前已禁用`);
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new ToolError('工具参数必须是一个 JSON 对象');
    }
    validateValue(args, tool.parameters, 'arguments');
    return tool;
  }

  // Executes an already validated tool with timeout + abort support.
  async execute(name, args, ctx) {
    const tool = this.validate(name, args);
    const rawTimeout = typeof tool.timeout === 'function' ? tool.timeout(args) : tool.timeout;
    const timeoutMs = Math.max(1000, Number(rawTimeout) || 0) || ctx.defaultTimeout || 60000;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (ctx.signal) {
      if (ctx.signal.aborted) throw new AbortError();
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const toolCtx = { ...ctx, signal: controller.signal, toolName: name, defaultTimeout: timeoutMs };
    const started = Date.now();
    try {
      const result = await Promise.race([
        Promise.resolve(tool.handler(args, toolCtx)),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(timedOut ? new ToolError(`工具 ${name} 执行超时（${timeoutMs}ms）`, { timeout: true }) : new AbortError());
          });
        }),
      ]);
      const normalized =
        typeof result === 'string'
          ? { output: result }
          : { output: result?.output ?? '', meta: result?.meta || {}, isError: !!result?.isError };
      return { ...normalized, durationMs: Date.now() - started };
    } finally {
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = { ToolRegistry, validateValue };
