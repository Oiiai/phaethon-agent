'use strict';
const path = require('node:path');
const { AbortError, ProviderError, ToolError, PermissionDenied } = require('../errors');
const { buildSystemPrompt } = require('./prompts');
const { parseToolCalls } = require('./toolcall');
const { normalizeArgs, makeCallId } = require('../providers/base');
const { truncateMiddle } = require('../tools/shell');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function summarizeCall(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (name === 'update_todos' && Array.isArray(args.todos)) return `${args.todos.length} 项任务`;
  if (name === 'batch_files' && Array.isArray(args.operations)) return `${args.operations.length} 个文件操作`;
  if (name === 'json_process') return [args.action, args.path].filter(Boolean).join(' ');
  const pick = ['command', 'path', 'file_path', 'url', 'query', 'pattern', 'from', 'to', 'action'];
  for (const key of pick) {
    if (typeof args[key] === 'string' && args[key]) {
      const v = args[key].replace(/\s+/g, ' ');
      return v.length > 110 ? v.slice(0, 107) + '...' : v;
    }
  }
  const json = JSON.stringify(args);
  return json.length > 110 ? json.slice(0, 107) + '...' : json;
}

class AgentEngine {
  constructor({ config, store, hub, registry, permissions, emit }) {
    this.config = config;
    this.store = store;
    this.hub = hub;
    this.registry = registry;
    this.pm = permissions;
    this.emit = emit;
    this.runs = new Map();
    this.strategyCache = new Map();
  }

  isRunning(conversationId) {
    return this.runs.has(conversationId);
  }

  async start({ conversationId, text }) {
    if (this.runs.has(conversationId)) throw new Error('当前会话已有任务在运行');
    const conv = this.store.get(conversationId);
    if (!conv) throw new Error('会话不存在');
    const controller = new AbortController();
    const run = {
      controller,
      cleanupFns: [],
      runId: makeCallId(),
      toolSeq: 0,
      streamText: null,
    };
    this.runs.set(conversationId, run);
    // Run asynchronously; progress is delivered through events.
    setImmediate(() => {
      this._run(conv, text, run).catch((err) => {
        this.emit({ conversationId, type: 'run:end', status: 'error', error: err.message || String(err) });
      });
    });
    return { runId: run.runId };
  }

  cancel(conversationId) {
    const run = this.runs.get(conversationId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  cancelAll() {
    for (const run of this.runs.values()) run.controller.abort();
  }

  _mode(providerId, model, cfg) {
    const key = `${providerId}:${model}`;
    const strategy = cfg.toolStrategy || 'auto';
    if (strategy === 'prompt') return 'prompt';
    if (strategy === 'native') return 'native';
    return this.strategyCache.get(key) || 'native';
  }

  _buildMessages(conv, system, mode, cfg) {
    const budgetChars = Math.max(
      4000,
      Math.min(this.config.all().agent.contextChars || 32000, (Number(cfg.contextLength) || 4096) * 3)
    );
    const frozen = conv.__frozen || conv.messages;
    const history = [];
    for (const m of frozen) {
      if (m.role === 'user') history.push({ role: 'user', content: m.content || '' });
      else if (m.role === 'assistant') {
        if (mode === 'prompt') {
          let text = m.content || '';
          if (m.toolCalls?.length) {
            const calls = m.toolCalls
              .map((tc) => `<tool_call>${JSON.stringify({ name: tc.name, arguments: tc.arguments || {} })}</tool_call>`)
              .join('\n');
            text = text ? `${text}\n${calls}` : calls;
          }
          if (text) history.push({ role: 'assistant', content: text });
        } else {
          history.push({ role: 'assistant', content: m.content || '', toolCalls: m.toolCalls || [] });
        }
      } else if (m.role === 'tool') {
        if (mode === 'prompt') {
          history.push({
            role: 'user',
            content: `<tool_result name="${m.name || 'tool'}"${m.isError ? ' error="true"' : ''}>\n${m.content}\n</tool_result>`,
          });
        } else {
          history.push({ role: 'tool', toolCallId: m.toolCallId, name: m.name, content: m.content || '' });
        }
      }
    }
    // Trim oldest messages to fit the character budget.
    let total = 0;
    const picked = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const m = history[i];
      const size =
        (m.content?.length || 0) +
        (m.toolCalls?.length ? JSON.stringify(m.toolCalls).length : 0) +
        24;
      if (picked.length && total + size > budgetChars) break;
      picked.unshift(m);
      total += size;
    }
    while (picked.length && picked[0].role === 'tool') picked.shift();
    while (picked.length && picked[0].role === 'assistant' && !picked[0].content && picked[0].toolCalls?.length) picked.shift();
    return [{ role: 'system', content: system }, ...picked];
  }

  async _run(conv, text, run) {
    const cid = conv.id;
    const signal = run.controller.signal;
    const emit = (ev) => this.emit({ conversationId: cid, ...ev });
    const cfgAll = () => this.config.all();
    let limitReached = false;
    let currentCall = null;

    let userText = typeof text === 'string' ? text.trim() : '';
    if (userText) {
      const userMsg = { role: 'user', content: userText, ts: Date.now() };
      conv.messages.push(userMsg);
      if (!conv.title || conv.title === '新任务') {
        conv.title = userText.replace(/\s+/g, ' ').slice(0, 30) + (userText.length > 30 ? '…' : '');
      }
      this.store.save(conv);
      emit({ type: 'user_message', message: userMsg });
      emit({
        type: 'conversation:updated',
        conversation: { id: conv.id, title: conv.title, updatedAt: conv.updatedAt, createdAt: conv.createdAt },
      });
    }

    emit({ type: 'run:start', runId: run.runId });
    const repeatCounts = new Map();

    try {
      const cfgAllValue = cfgAll();
      const providerCfg = cfgAllValue.providers[cfgAllValue.providers.active];
      const provider = this.hub.active();
      if (!providerCfg.model) {
        throw new ProviderError('尚未选择模型。请在设置中检测本地服务并选择一个模型。');
      }
      const maxIterations = Math.max(1, Number(cfgAllValue.agent.maxIterations) || 12);

      for (let iteration = 1; iteration <= maxIterations; iteration++) {
        if (signal.aborted) throw new AbortError();
        emit({ type: 'run:status', phase: 'thinking', iteration });

        let mode = this._mode(provider.id, providerCfg.model, providerCfg);
        const tools = this.registry.active();
        let result = null;
        let content = '';
        let assistantStartEmitted = false;

        for (let attempt = 0; attempt < 2; attempt++) {
          const system = buildSystemPrompt({
            workspace: this.pm.workspaceRoot,
            platform: process.platform === 'win32' ? 'windows' : process.platform,
            shell: process.platform === 'win32' ? 'powershell' : 'bash',
            promptMode: mode === 'prompt',
            tools,
          });
          const messages = this._buildMessages(conv, system, mode, providerCfg);
          emit({ type: 'assistant:start' });
          assistantStartEmitted = true;
          content = '';
          run.streamText = '';
          try {
            const res = await provider.chat({
              model: providerCfg.model,
              messages,
              tools: mode === 'native' ? this.registry.specs() : null,
              options: {
                temperature: providerCfg.temperature,
                topP: providerCfg.topP,
                contextLength: providerCfg.contextLength,
              },
              signal,
              onDelta: (delta) => {
                content += delta;
                run.streamText += delta;
                emit({ type: 'assistant:delta', delta });
              },
            });
            result = res;
            break;
          } catch (e) {
            const canFallback =
              e instanceof ProviderError &&
              e.capability &&
              mode === 'native' &&
              (providerCfg.toolStrategy || 'auto') === 'auto' &&
              attempt === 0;
            if (canFallback) {
              mode = 'prompt';
              this.strategyCache.set(`${provider.id}:${providerCfg.model}`, 'prompt');
              emit({ type: 'assistant:replace', content: '' });
              continue;
            }
            throw e;
          }
        }
        if (!result) throw new ProviderError('模型未返回内容');
        run.streamText = null;
        void assistantStartEmitted;

        content = result.content || content;
        let toolCalls = (result.toolCalls || []).map((tc) => {
          let args = normalizeArgs(tc.arguments);
          if (args && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, '__raw')) {
            args = tc.arguments;
          }
          return { id: tc.id || makeCallId(), name: tc.name, arguments: args };
        });

        if (mode === 'prompt') {
          const parsed = parseToolCalls(content, makeCallId);
          if (parsed.calls.length) {
            content = parsed.text;
            emit({ type: 'assistant:replace', content });
            toolCalls = parsed.calls;
          }
        }

        // Normalize ids unique within message.
        const seenIds = new Set();
        for (const tc of toolCalls) {
          let id = tc.id;
          while (!id || seenIds.has(id)) id = makeCallId();
          seenIds.add(id);
          tc.id = id;
          if (typeof tc.arguments === 'string') {
            try {
              tc.arguments = JSON.parse(tc.arguments);
            } catch {
              /* keep raw string so validation reports it */
            }
          }
        }

        if (!toolCalls.length) {
          if (!content.trim()) throw new ProviderError('模型返回了空响应');
          const assistantMsg = { role: 'assistant', content, ts: Date.now() };
          conv.messages.push(assistantMsg);
          this.store.save(conv);
          emit({ type: 'assistant:done', message: assistantMsg });
          emit({ type: 'run:end', status: 'done' });
          return;
        }

        const assistantMsg = { role: 'assistant', content, toolCalls, ts: Date.now() };
        conv.messages.push(assistantMsg);
        this.store.save(conv);
        emit({ type: 'assistant:done', message: assistantMsg });

        for (let ci = 0; ci < toolCalls.length; ci++) {
          if (signal.aborted) {
            // Fill remaining calls as cancelled to keep history consistent.
            for (let k = ci; k < toolCalls.length; k++) {
              const tc = toolCalls[k];
              emit({ type: 'tool:start', callId: tc.id, name: tc.name, args: tc.arguments, summary: summarizeCall(tc.name, tc.arguments) });
              emit({ type: 'tool:end', callId: tc.id, ok: false, output: '任务已取消', cancelled: true, durationMs: 0 });
              conv.messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: '任务已取消', isError: true, ts: Date.now() });
            }
            this.store.save(conv);
            throw new AbortError();
          }
          const tc = toolCalls[ci];
          const startedAt = Date.now();
          currentCall = tc;
          emit({
            type: 'tool:start',
            callId: tc.id,
            name: tc.name,
            args: tc.arguments,
            summary: summarizeCall(tc.name, tc.arguments),
          });
          let out;
          let isError = false;
          let meta = {};
          let durationMs = 0;
          let ended = false;

          const finish = (output, err, extra = {}) => {
            const clipped = String(output ?? '');
            if (!ended) {
              ended = true;
              emit({
                type: 'tool:end',
                callId: tc.id,
                ok: !err,
                output: clipped,
                error: err ? clipped : undefined,
                durationMs: extra.durationMs ?? Date.now() - startedAt,
                meta: extra.meta || {},
                cancelled: !!extra.cancelled,
              });
            }
            conv.messages.push({
              role: 'tool',
              toolCallId: tc.id,
              name: tc.name,
              content: clipped,
              isError: !!err,
              ts: Date.now(),
            });
            this.store.save(conv);
          };

          try {
            if (signal.aborted) throw new AbortError();
            if (typeof tc.arguments !== 'object' || tc.arguments === null || Array.isArray(tc.arguments)) {
              throw new ToolError('工具参数必须是 JSON 对象');
            }
            const tool = this.registry.validate(tc.name, tc.arguments);
            await this.pm.ensureTool(tool, tc.arguments, {
              conversationId: cid,
              workspace: this.pm.workspaceRoot,
              signal,
              toolName: tc.name,
            });
            const sig = `${tc.name}:${stableStringify(tc.arguments)}`;
            if ((repeatCounts.get(sig) || 0) >= 2) {
              out = `已阻止重复调用：完全相同的 ${tc.name} 调用已成功执行 2 次。请不要重复同一操作，改用其他方法或直接回答用户。`;
              isError = true;
              meta = { blocked: 'repeat' };
              finish(out, true, { meta, durationMs: 0 });
            } else {
              const callCtx = {
                conversationId: cid,
                workspace: this.pm.workspaceRoot,
                permissions: this.pm,
                signal,
                toolName: tc.name,
                defaultTimeout: Number(cfgAllValue.agent.toolTimeout) || 60000,
                maxOutputChars: Number(cfgAllValue.agent.maxOutputChars) || 16000,
                onOutput: (ev) => emit({ type: 'tool:output', callId: tc.id, stream: ev.stream, chunk: ev.chunk, processId: ev.processId }),
                onCleanup: (fn) => run.cleanupFns.push(fn),
                setTodos: (todos) => {
                  conv.todos = todos;
                  this.store.save(conv);
                  emit({ type: 'todos:update', todos });
                },
              };
              const res = await this.registry.execute(tc.name, tc.arguments, callCtx);
              durationMs = res.durationMs;
              meta = res.meta || {};
              let output = res.output || '';
              const maxChars = Number(cfgAllValue.agent.maxOutputChars) || 16000;
              if (output.length > maxChars) output = truncateMiddle(output, maxChars);
              isError = !!res.isError;
              out = output;
              if (!isError) repeatCounts.set(sig, (repeatCounts.get(sig) || 0) + 1);
              finish(output, isError, { meta, durationMs });
            }
          } catch (e) {
            if (e instanceof AbortError || signal.aborted) {
              finish('任务已取消', true, { cancelled: true });
              // Mark remaining calls cancelled as well.
              for (let k = ci + 1; k < toolCalls.length; k++) {
                const rest = toolCalls[k];
                emit({ type: 'tool:start', callId: rest.id, name: rest.name, args: rest.arguments, summary: summarizeCall(rest.name, rest.arguments) });
                emit({ type: 'tool:end', callId: rest.id, ok: false, output: '任务已取消', cancelled: true, durationMs: 0 });
                conv.messages.push({ role: 'tool', toolCallId: rest.id, name: rest.name, content: '任务已取消', isError: true, ts: Date.now() });
              }
              this.store.save(conv);
              throw new AbortError();
            }
            if (e instanceof PermissionDenied) {
              finish(`操作被拒绝：${e.message}`, true, { meta: { denied: true } });
            } else if (e instanceof ToolError) {
              finish(`错误：${e.message}`, true, { meta: e.meta });
            } else {
              finish(`错误：${e.message || String(e)}`, true);
            }
          }
          currentCall = null;
          emit({ type: 'run:status', phase: 'thinking', iteration, ranTool: true });
        }

        if (iteration === maxIterations) {
          limitReached = true;
          break;
        }
        // Small breathing room between iterations; abort-aware.
        if (signal.aborted) throw new AbortError();
      }

      if (limitReached) {
        const notice = {
          role: 'assistant',
          content: `已达到最大执行步数（${maxIterations}），任务已暂停。发送“继续”可让 Agent 接着处理。`,
          ts: Date.now(),
          notice: true,
        };
        conv.messages.push(notice);
        this.store.save(conv);
        emit({ type: 'assistant:start' });
        emit({ type: 'assistant:replace', content: notice.content });
        emit({ type: 'assistant:done', message: notice });
        emit({ type: 'run:end', status: 'limit' });
        return;
      }
    } catch (e) {
      if (e instanceof AbortError || signal.aborted || e?.aborted) {
        const partial = run.streamText;
        if (partial && partial.trim()) {
          const msg = { role: 'assistant', content: partial, ts: Date.now(), cancelled: true };
          conv.messages.push(msg);
          this.store.save(conv);
          emit({ type: 'assistant:replace', content: partial });
          emit({ type: 'assistant:done', message: msg });
        } else {
          emit({ type: 'assistant:discard' });
        }
        emit({ type: 'run:end', status: 'cancelled' });
      } else {
        emit({ type: 'assistant:discard' });
        let message = e?.message || String(e);
        let hint = '';
        if (/无法连接本地模型服务/.test(message)) {
          hint = `检查 ${this.hub.active().baseUrl} 是否可访问，或在设置中重新检测。`;
        }
        emit({ type: 'run:end', status: 'error', error: message, hint });
      }
    } finally {
      if (signal.aborted) {
        for (const fn of run.cleanupFns) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
      }
      this.runs.delete(cid);
      void currentCall;
    }
  }
}

module.exports = { AgentEngine, stableStringify, summarizeCall };
