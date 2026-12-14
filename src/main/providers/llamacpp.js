'use strict';
const { ProviderError } = require('../errors');
const { normalizeArgs, makeCallId, readError, looksLikeToolUnsupported, friendlyFetchError } = require('./base');

function toOpenAiMessages(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const out = { role: 'assistant', content: m.content || '' };
      if (m.toolCalls?.length) {
        out.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id || makeCallId(),
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) },
        }));
      }
      return out;
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId || m.id || 'call_0', content: String(m.content ?? '') };
    }
    return { role: m.role, content: m.content ?? '' };
  });
}

class LlamaCppProvider {
  constructor(cfg) {
    this.id = 'llamacpp';
    this.label = 'llama.cpp';
    this.cfg = cfg;
  }

  get baseUrl() {
    return String(this.cfg.url || 'http://127.0.0.1:8080').replace(/\/+$/, '');
  }

  async health() {
    const started = Date.now();
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (res.ok) return { ok: true, latency: Date.now() - started };
      if (res.status !== 404) {
        let detail = '';
        try {
          const data = await res.json();
          detail = data.error?.message || data.status || '';
        } catch {
          /* ignore */
        }
        return { ok: false, error: `llama.cpp 返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`, latency: Date.now() - started };
      }
      // Older builds may not expose /health: fall back to /v1/models.
      const models = await fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(2500) });
      if (models.ok) return { ok: true, latency: Date.now() - started };
      return { ok: false, error: `llama.cpp 返回 HTTP ${models.status}`, latency: Date.now() - started };
    } catch (e) {
      return { ok: false, error: friendlyFetchError(e, this.baseUrl).message, latency: Date.now() - started };
    }
  }

  async listModels() {
    let res;
    try {
      res = await fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(5000) });
    } catch (e) {
      throw friendlyFetchError(e, this.baseUrl);
    }
    if (!res.ok) throw new ProviderError(`llama.cpp 返回 HTTP ${res.status}: ${await readError(res)}`);
    const data = await res.json();
    return (data.data || []).map((m) => ({
      id: m.id,
      name: m.id,
      size: null,
      family: m.owned_by || '',
      parameters: '',
      quantization: '',
      contextLength: m.meta?.n_ctx_train || null,
    }));
  }

  async chat({ model, messages, tools, options = {}, signal, onDelta }) {
    if (!model) throw new ProviderError('未选择模型');
    const body = {
      model,
      messages: toOpenAiMessages(messages),
      stream: true,
      temperature: Number.isFinite(+options.temperature) ? +options.temperature : 0.3,
      top_p: Number.isFinite(+options.topP) ? +options.topP : 0.9,
    };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    let res;
    try {
      res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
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

    const contentType = res.headers.get('content-type') || '';
    // Non-streaming JSON fallback (some proxies ignore stream:true).
    if (contentType.includes('application/json')) {
      const data = await res.json();
      const msg = data.choices?.[0]?.message || {};
      const content = msg.content || '';
      if (content) onDelta?.(content);
      const toolCalls = (msg.tool_calls || []).map((tc) => ({
        id: tc.id || makeCallId(),
        name: tc.function?.name,
        arguments: normalizeArgs(tc.function?.arguments),
      })).filter((c) => c.name);
      return { content, toolCalls };
    }

    let content = '';
    const callMap = new Map();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;
    const handleData = (payload) => {
      if (payload === '[DONE]') return;
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        return;
      }
      if (obj.error) {
        const msg = typeof obj.error === 'string' ? obj.error : obj.error.message || JSON.stringify(obj.error);
        throw new ProviderError(msg, { capability: looksLikeToolUnsupported(msg) });
      }
      const choice = obj.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || choice.message || {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const part of delta.tool_calls) {
          const idx = part.index ?? 0;
          let entry = callMap.get(idx);
          if (!entry) {
            entry = { id: '', name: '', argsRaw: '' };
            callMap.set(idx, entry);
          }
          if (part.id) entry.id = part.id;
          if (part.function?.name) entry.name += part.function.name;
          if (part.function?.arguments) entry.argsRaw += part.function.arguments;
        }
      }
      if (choice.finish_reason) finished = true;
    };
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('data:')) handleData(line.slice(5).trim());
        }
      }
      buffer += decoder.decode();
      const rest = buffer.trim();
      if (rest.startsWith('data:')) handleData(rest.slice(5).trim());
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if (signal?.aborted) {
        const err = new ProviderError('任务已取消');
        err.aborted = true;
        throw err;
      }
      throw new ProviderError(`读取 llama.cpp 流失败：${e.message}`);
    }
    void finished;
    const toolCalls = [...callMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => ({
        id: c.id || makeCallId(),
        name: c.name,
        arguments: normalizeArgs(c.argsRaw),
      }))
      .filter((c) => c.name);
    return { content, toolCalls };
  }
}

module.exports = { LlamaCppProvider };
