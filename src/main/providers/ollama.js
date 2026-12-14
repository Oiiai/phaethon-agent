'use strict';
const { ProviderError } = require('../errors');
const { normalizeArgs, makeCallId, readError, looksLikeToolUnsupported, friendlyFetchError } = require('./base');

function toOllamaMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out = { role: 'assistant', content: m.content || '' };
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((tc) => ({
          function: { name: tc.name, arguments: tc.arguments || {} },
        }));
      }
      return out;
    }
    if (m.role === 'tool') {
      return { role: 'tool', content: String(m.content ?? ''), ...(m.name ? { tool_name: m.name } : {}) };
    }
    return { role: m.role, content: m.content ?? '' };
  });
}

class OllamaProvider {
  constructor(cfg) {
    this.id = 'ollama';
    this.label = 'Ollama';
    this.cfg = cfg;
  }

  get baseUrl() {
    return String(this.cfg.url || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  }

  req(path, init = {}, timeoutMs = 4000) {
    const headers = { ...(init.headers || {}) };
    if (init.body) headers['content-type'] = 'application/json';
    const signal = init.signal || AbortSignal.timeout(timeoutMs);
    return fetch(`${this.baseUrl}${path}`, { ...init, headers, signal });
  }

  async health() {
    const started = Date.now();
    try {
      const res = await this.req('/api/tags', { method: 'GET' }, 2500);
      if (!res.ok) {
        const msg = await readError(res);
        return { ok: false, error: `Ollama 返回 HTTP ${res.status}: ${msg}`, latency: Date.now() - started };
      }
      const data = await res.json();
      const count = Array.isArray(data.models) ? data.models.length : 0;
      return { ok: true, latency: Date.now() - started, modelCount: count };
    } catch (e) {
      return { ok: false, error: friendlyFetchError(e, this.baseUrl).message, latency: Date.now() - started };
    }
  }

  async listModels() {
    let res;
    try {
      res = await this.req('/api/tags', { method: 'GET' }, 5000);
    } catch (e) {
      throw friendlyFetchError(e, this.baseUrl);
    }
    if (!res.ok) throw new ProviderError(`Ollama 返回 HTTP ${res.status}: ${await readError(res)}`);
    const data = await res.json();
    return (data.models || [])
      .map((m) => ({
        id: m.name || m.model,
        name: m.name || m.model,
        size: m.size,
        family: m.details?.family || '',
        parameters: m.details?.parameter_size || '',
        quantization: m.details?.quantization_level || '',
        contextLength: null,
      }))
      .filter((m) => m.id);
  }

  async chat({ model, messages, tools, options = {}, signal, onDelta }) {
    if (!model) throw new ProviderError('未选择模型');
    const body = {
      model,
      messages: toOllamaMessages(messages),
      stream: true,
      options: {
        temperature: Number.isFinite(+options.temperature) ? +options.temperature : 0.3,
        top_p: Number.isFinite(+options.topP) ? +options.topP : 0.9,
      },
    };
    if (Number(options.contextLength) > 0) body.options.num_ctx = Math.floor(+options.contextLength);
    if (tools?.length) {
      body.tools = tools;
    }

    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      throw friendlyFetchError(e, this.baseUrl);
    }
    if (!res.ok) {
      const msg = await readError(res);
      throw new ProviderError(msg, { status: res.status, capability: looksLikeToolUnsupported(msg) });
    }

    let content = '';
    const toolCalls = [];
    const decoder = new TextDecoder();
    let buffer = '';
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (obj.error) {
        const msg = typeof obj.error === 'string' ? obj.error : obj.error.message || JSON.stringify(obj.error);
        throw new ProviderError(msg, { capability: looksLikeToolUnsupported(msg) });
      }
      const msg = obj.message;
      if (!msg) return;
      if (typeof msg.content === 'string' && msg.content) {
        content += msg.content;
        onDelta?.(msg.content);
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fn = tc.function || {};
          if (!fn.name) continue;
          toolCalls.push({
            id: tc.id || makeCallId(),
            name: fn.name,
            arguments: normalizeArgs(fn.arguments),
          });
        }
      }
    };
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if (signal?.aborted) {
        const err = new ProviderError('任务已取消');
        err.aborted = true;
        throw err;
      }
      throw new ProviderError(`读取 Ollama 流失败：${e.message}`);
    }
    return { content, toolCalls };
  }
}

module.exports = { OllamaProvider };
