'use strict';
const { ProviderError } = require('../errors');

function normalizeArgs(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return {};
    try {
      const v = JSON.parse(t);
      return v && typeof v === 'object' ? v : {};
    } catch {
      return { __raw: raw };
    }
  }
  return { __raw: String(raw) };
}

let callSeq = 0;
function makeCallId() {
  callSeq = (callSeq + 1) % 1e9;
  return `call_${Date.now().toString(36)}_${callSeq}`;
}

async function readError(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  let message = text.trim();
  try {
    const data = JSON.parse(text);
    message = data.error?.message || data.error || data.message || message;
    if (typeof message === 'object') message = JSON.stringify(message);
  } catch {
    /* keep text */
  }
  return String(message || `HTTP ${res.status}`).slice(0, 500);
}

function looksLikeToolUnsupported(message) {
  const m = String(message || '');
  return /tool/i.test(m) && /(not support|unsupported|does not|doesn't|failed to parse|template|not available|invalid)/i.test(m);
}

function friendlyFetchError(err, url) {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
    const e = new ProviderError('请求已取消');
    e.aborted = true;
    return e;
  }
  const code = err?.cause?.code || err?.code || '';
  if (code === 'ECONNREFUSED' || /fetch failed/i.test(err?.message || '')) {
    return new ProviderError(`无法连接本地模型服务（${url}）。请确认服务已启动且地址正确。`);
  }
  return new ProviderError(`请求失败：${err?.message || err}`);
}

function clampOpts(options = {}) {
  const out = {};
  for (const k of ['temperature', 'topP', 'top_p', 'contextLength', 'maxTokens']) {
    const v = Number(options[k]);
    if (Number.isFinite(v) && v > 0 || (k === 'temperature' && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

module.exports = {
  normalizeArgs,
  makeCallId,
  readError,
  looksLikeToolUnsupported,
  friendlyFetchError,
  clampOpts,
};
