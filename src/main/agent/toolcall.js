'use strict';

// Parses tool calls emitted as text by models without native tool-calling support.
// Accepts: <tool_call>{...}</tool_call>, <tool_call>...</tool_call> with minor noise,
// fenced ```json blocks, and JSON arrays of calls.

function tryJson(str) {
  if (typeof str !== 'string') return null;
  const trimmed = str.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through */
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeCall(obj, makeCallId) {
  if (!obj || typeof obj !== 'object') return null;
  const source = obj.function && typeof obj.function === 'object' ? obj.function : obj;
  const name = source.name || source.tool || source.tool_name;
  if (!name || typeof name !== 'string') return null;
  let args = source.arguments ?? source.args ?? source.parameters ?? source.input ?? {};
  if (typeof args === 'string') {
    if (!args.trim()) args = {};
    else {
      try {
        args = JSON.parse(args);
      } catch {
        return null;
      }
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  return { id: source.id || obj.id || makeCallId(), name, arguments: args };
}

function callsFromJsonValue(value, makeCallId) {
  if (Array.isArray(value)) {
    return value.map((v) => normalizeCall(v, makeCallId)).filter(Boolean);
  }
  const one = normalizeCall(value, makeCallId);
  return one ? [one] : [];
}

function parseToolCalls(text, makeCallId) {
  if (!text) return { calls: [], text: '', raw: text || '' };
  let cleaned = String(text);
  const calls = [];

  // 1. Tagged blocks: <tool_call>...</tool_call>
  cleaned = cleaned.replace(/<tool_call>([\s\S]*?)<\/tool_call>/gi, (match, inner) => {
    const parsed = tryJson(inner.replace(/^```(?:json)?|```$/gim, '').trim());
    if (parsed) {
      calls.push(...callsFromJsonValue(parsed, makeCallId));
      return '';
    }
    return match;
  });

  // 2. Unclosed tag: <tool_call>{...}
  if (!calls.length) {
    cleaned = cleaned.replace(/<tool_call>\s*([\s\S]*)$/i, (match, inner) => {
      const parsed = tryJson(inner);
      if (parsed) {
        calls.push(...callsFromJsonValue(parsed, makeCallId));
        return '';
      }
      return match;
    });
  }

  // 3. Fenced JSON blocks
  cleaned = cleaned.replace(/```(?:json)?\s*([\s\S]*?)```/gi, (match, inner) => {
    const parsed = tryJson(inner);
    if (!parsed) return match;
    const found = callsFromJsonValue(parsed, makeCallId);
    if (found.length && looksLikeCall(parsed)) {
      calls.push(...found);
      return '';
    }
    return match;
  });

  // 4. Bare JSON object / array that is clearly a tool call
  if (!calls.length) {
    const trimmed = cleaned.trim();
    const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[');
    if (looksJson) {
      const parsed = tryJson(trimmed);
      if (parsed && looksLikeCall(parsed)) {
        const found = callsFromJsonValue(parsed, makeCallId);
        if (found.length) {
          calls.push(...found);
          cleaned = '';
        }
      }
    }
  }

  const dedupIds = new Set();
  for (const c of calls) {
    let id = c.id;
    while (!id || dedupIds.has(id)) id = makeCallId();
    dedupIds.add(id);
    c.id = id;
  }
  return { calls, text: cleaned.trim(), raw: String(text) };
}

function looksLikeCall(value) {
  const items = Array.isArray(value) ? value : [value];
  if (!items.length) return false;
  return items.every((o) => {
    if (!o || typeof o !== 'object') return false;
    const source = o.function && typeof o.function === 'object' ? o.function : o;
    const hasName = typeof (source.name || source.tool || source.tool_name) === 'string';
    const hasArgs = 'arguments' in source || 'args' in source || 'parameters' in source || 'input' in source;
    return hasName && hasArgs;
  });
}

module.exports = { parseToolCalls };
