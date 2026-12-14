import { renderMarkdown, escapeHtml } from './markdown.js';

const $ = (sel) => document.querySelector(sel);

const SUGGESTIONS = [
  { icon: 'folder', label: '梳理当前工作区的目录结构和文件用途', prompt: '梳理当前工作区的目录结构和主要文件的用途，用简洁的中文总结。' },
  { icon: 'terminal', label: '写一个快速排序脚本并运行验证', prompt: '在工作区写一个 Python 快速排序脚本，并运行几个测试用例验证结果正确。' },
  { icon: 'globe', label: '搜索 Node.js 当前 LTS 版本并总结要点', prompt: '搜索 Node.js 当前的 LTS 版本，抓取官方页面要点并用中文简短总结。' },
];

const state = {
  config: null,
  workspace: '',
  platform: '',
  version: '',
  conversations: [],
  activeId: null,
  conv: null,
  models: [],
  providerState: 'checking', // checking | ok | offline
  providerOk: false,
  probeError: '',
  probeUrl: '',
  probeCache: {},
  running: false,
  stopping: false,
  runSteps: [],
  runStepSeq: 0,
  timelineSeq: 0,
  stream: null,
  stepEls: new Map(),
  pendingPerm: null,
  todos: [],
  settingsDraft: null,
  editingProvider: 'ollama',
  toastTimer: null,
};

/* ───────── helpers ───────── */
const icon = (name, cls = 'icon') => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDur(ms) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
}

function relTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return '昨天';
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toolIcon(name) {
  if (name === 'run_command' || name === 'manage_process') return 'terminal';
  if (name === 'web_search' || name === 'fetch_page' || name === 'http_request') return 'globe';
  if (name === 'system_info' || name === 'current_time' || name === 'json_process') return 'cpu';
  if (name === 'update_todos') return 'list';
  return 'file';
}

function summarizeArgs(name, args) {
  if (!args || typeof args !== 'object') return typeof args === 'string' ? args.slice(0, 110) : '';
  if (name === 'update_todos' && Array.isArray(args.todos)) return args.todos.length + ' 项任务';
  if (name === 'batch_files' && Array.isArray(args.operations)) return args.operations.length + ' 个文件操作';
  if (name === 'json_process') return [args.action, args.path].filter(Boolean).join(' ');
  for (const key of ['command', 'path', 'file_path', 'url', 'query', 'pattern', 'from', 'to', 'action']) {
    if (typeof args[key] === 'string' && args[key]) {
      const v = args[key].replace(/\s+/g, ' ');
      return v.length > 110 ? v.slice(0, 107) + '...' : v;
    }
  }
  let json;
  try {
    json = JSON.stringify(args);
  } catch {
    json = '';
  }
  return json.length > 110 ? json.slice(0, 107) + '...' : json;
}

function formatArgs(args) {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function toast(text) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function providerLabel(id) {
  return id === 'llamacpp' ? 'llama.cpp' : 'Ollama';
}

function isNearBottom(el, threshold = 90) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

function scrollBottom(force = false) {
  const tl = $('#timeline');
  if (!tl) return;
  if (force || isNearBottom(tl)) tl.scrollTop = tl.scrollHeight;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败');
  }
}

/* ───────── theme / layout ───────── */
function applyTheme(pref) {
  state.themePref = pref || 'system';
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const actual = state.themePref === 'dark' || (state.themePref === 'system' && systemDark) ? 'dark' : 'light';
  document.documentElement.dataset.theme = actual;
  const btn = $('#theme-btn');
  if (btn) {
    btn.innerHTML = icon(actual === 'dark' ? 'sun' : 'moon');
    btn.title = actual === 'dark' ? '切换到亮色' : '切换到暗色';
  }
}

function applyInspector(visible) {
  const inspector = $('#inspector');
  const btn = $('#inspector-btn');
  const show = visible && window.innerWidth > 1060;
  if (inspector) inspector.hidden = !show;
  if (btn) btn.setAttribute('aria-pressed', String(show));
}

/* ───────── sidebar ───────── */
function renderConvList() {
  const nav = $('#conv-list');
  nav.innerHTML = '';
  const items = state.conversations.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const c of items) {
    const item = document.createElement('div');
    item.className = 'conv-item' + (c.id === state.activeId ? ' active' : '');
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'conv-main';
    const name = document.createElement('span');
    name.className = 'conv-name';
    name.textContent = c.title || '新任务';
    const time = document.createElement('span');
    time.className = 'conv-time';
    time.textContent = relTime(c.updatedAt);
    main.append(name, time);
    main.addEventListener('click', () => openConversation(c.id));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'conv-del';
    del.title = '删除会话';
    del.setAttribute('aria-label', '删除会话');
    del.innerHTML = icon('trash');
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.running && c.id === state.activeId) {
        toast('当前任务运行中，请先停止');
        return;
      }
      if (!window.confirm(`删除会话「${c.title || '新任务'}」？`)) return;
      await window.phaethon.deleteConversation(c.id);
      state.conversations = state.conversations.filter((x) => x.id !== c.id);
      if (state.activeId === c.id) {
        if (state.conversations.length) {
          await openConversation(state.conversations[0].id);
        } else {
          await createConversation();
        }
      } else {
        renderConvList();
      }
    });
    item.append(main, del);
    nav.appendChild(item);
  }
}

let titleEditClick = null;
function updateHeader() {
  const el = $('#conv-title');
  el.textContent = state.conv?.title || '新任务';
  el.title = state.conv?.title || '';
}

async function openConversation(id) {
  if (state.running) {
    toast('当前任务运行中，请先停止');
    return;
  }
  const conv = await window.phaethon.getConversation(id);
  if (!conv) {
    toast('会话不存在');
    return;
  }
  state.activeId = id;
  state.conv = conv;
  state.todos = conv.todos || [];
  state.stream = null;
  state.stepEls.clear();
  state.pendingPerm = null;
  state.timelineSeq = 0;
  renderConvList();
  updateHeader();
  renderTimeline();
  updateContext();
}

async function createConversation() {
  if (state.running) {
    toast('当前任务运行中，请先停止');
    return;
  }
  const conv = await window.phaethon.newConversation();
  state.conversations.unshift({ id: conv.id, title: conv.title, createdAt: conv.createdAt, updatedAt: conv.updatedAt });
  state.activeId = conv.id;
  state.conv = conv;
  state.todos = [];
  state.stream = null;
  state.stepEls.clear();
  state.timelineSeq = 0;
  renderConvList();
  updateHeader();
  renderTimeline();
  updateContext();
  $('#input')?.focus();
}

async function refreshConversations() {
  state.conversations = await window.phaethon.listConversations();
  renderConvList();
}

/* ───────── hero / timeline ───────── */
function renderHero() {
  const tl = $('#timeline');
  tl.innerHTML = '';
  const hero = document.createElement('section');
  hero.className = 'hero';
  hero.innerHTML = `
    <h2>让本地模型动手做事。</h2>
    <p>Phaethon 连接你机器上的 Ollama 或 llama.cpp，让模型读写文件、执行命令、检索网页，并把每一步摊开给你看。所有推理都在本机完成，高风险操作会先征求你的同意。</p>
    <div id="hero-setup"></div>
    <div class="suggestions">
      ${SUGGESTIONS.map(
        (s, i) =>
          `<button type="button" class="suggestion" data-idx="${i}">${icon(s.icon)}<span>${escapeHtml(s.label)}</span></button>`
      ).join('')}
    </div>
  `;
  hero.querySelectorAll('.suggestion').forEach((btn) => {
    btn.addEventListener('click', () => sendPrompt(SUGGESTIONS[Number(btn.dataset.idx)].prompt));
  });
  tl.appendChild(hero);
  updateHeroSetup();
}

function updateHeroSetup() {
  const box = $('#hero-setup');
  if (!box) return;
  const prev = box.querySelector('.hero-setup');
  if (state.providerState === 'ok') {
    if (prev) prev.remove();
    return;
  }
  const active = state.config?.providers?.active || 'ollama';
  const url = state.config?.providers?.[active]?.url || '';
  const label = providerLabel(active);
  const checking = state.providerState === 'checking';
  if (!prev) {
    const el = document.createElement('div');
    el.className = 'hero-setup';
    el.innerHTML = `<div class="hero-setup-text"></div><button type="button" class="btn btn-outline">打开设置</button>`;
    el.querySelector('button').addEventListener('click', () => openSettings({ provider: active }));
    box.appendChild(el);
  }
  const el = box.querySelector('.hero-setup');
  const text = el.querySelector('.hero-setup-text');
  text.innerHTML = '';
  const strong = document.createElement('strong');
  const span = document.createElement('span');
  if (checking) {
    strong.textContent = `正在检测 ${label}`;
    span.textContent = ` ${url}`;
  } else {
    strong.textContent = `${label} 未连接`;
    const cmd = active === 'ollama' ? 'ollama serve' : 'llama-server -m model.gguf';
    span.innerHTML = `启动 <code>${cmd}</code> 后点击重新检测，或配置服务地址。`;
  }
  text.append(strong, span);
  el.querySelector('button').textContent = checking ? '设置' : '打开设置';
  el.querySelector('button').onclick = () => openSettings({ provider: active });
}

function renderTimeline() {
  const tl = $('#timeline');
  state.stream = null;
  state.stepEls.clear();
  const messages = state.conv?.messages || [];
  state.timelineSeq = 0;
  if (!messages.length) {
    renderHero();
    renderStepsInspector([]);
    renderTodos();
    updateOfflineBanner();
    return;
  }
  tl.innerHTML = '';
  const results = new Map();
  for (const m of messages) {
    if (m.role === 'tool') results.set(m.toolCallId, m);
  }
  for (const m of messages) {
    if (m.role === 'user') appendUserMessage(m.content || '');
    else if (m.role === 'assistant') {
      if (m.notice) appendNotice(m.content || '', 'warn');
      else {
        const startIndex = state.timelineSeq;
        state.timelineSeq += m.toolCalls?.length || 0;
        tl.appendChild(buildAssistantTurn(m, results, startIndex));
      }
    }
  }
  scrollBottom(true);
  // Inspector shows the steps of the last assistant turn that used tools.
  const lastWithTools = [...messages].reverse().find((m) => m.role === 'assistant' && m.toolCalls?.length);
  let inspectorSteps = [];
  if (lastWithTools) {
    inspectorSteps = lastWithTools.toolCalls.map((tc, i) => {
      const r = results.get(tc.id);
      return {
        index: i + 1,
        name: tc.name,
        summary: summarizeArgs(tc.name, tc.arguments),
        status: r ? (r.isError ? 'error' : 'done') : 'cancelled',
      };
    });
  }
  renderStepsInspector(inspectorSteps);
  renderTodos();
  updateOfflineBanner();
}

function appendUserMessage(content) {
  const hero = $('#timeline .hero');
  if (hero) hero.remove();
  const wrap = document.createElement('div');
  wrap.className = 'msg-user';
  const bubble = document.createElement('div');
  bubble.className = 'user-bubble';
  bubble.textContent = content;
  wrap.appendChild(bubble);
  $('#timeline').appendChild(wrap);
}

function buildAssistantTurn(m, results, startIndex = 0) {
  const turn = document.createElement('div');
  turn.className = 'turn assistant-turn';
  turn.innerHTML = '<div class="turn-body"></div>';
  const body = turn.querySelector('.turn-body');
  if (m.content) {
    const prose = document.createElement('div');
    prose.className = 'prose';
    prose.innerHTML = renderMarkdown(m.content);
    body.appendChild(prose);
  }
  if (m.cancelled) {
    const tag = document.createElement('span');
    tag.className = 'cancelled-tag';
    tag.textContent = '已取消';
    body.appendChild(tag);
  }
  if (m.toolCalls?.length) {
    const list = document.createElement('div');
    list.className = 'tool-list';
    m.toolCalls.forEach((tc, i) => {
      const r = results?.get(tc.id);
      let status = 'cancelled';
      if (r) status = r.isError ? 'error' : 'done';
      const step = createStep({
        index: startIndex + i + 1,
        callId: tc.id,
        name: tc.name,
        args: tc.arguments,
        status,
        output: r ? r.content || '' : '',
        live: false,
      });
      if (status === 'error') openStep(step);
      list.appendChild(step);
      if (state.running) state.stepEls.set(tc.id, step);
    });
    body.appendChild(list);
  }
  return turn;
}

function appendNotice(content, kind = 'warn') {
  const el = document.createElement('div');
  el.className = `notice notice-${kind}`;
  el.innerHTML = `${icon(kind === 'error' ? 'alert' : 'sun')}<div><p class="notice-title"></p><p class="notice-text"></p></div>`;
  el.querySelector('.notice-title').textContent = kind === 'warn' ? '提示' : '出错了';
  el.querySelector('.notice-text').textContent = content;
  $('#timeline').appendChild(el);
}

/* ───────── step cards ───────── */
const STATUS_LABEL = {
  queued: '等待',
  running: '运行中',
  done: '完成',
  error: '失败',
  denied: '已拒绝',
  cancelled: '已取消',
};

function createStep({ index, callId, name, args, status, output, durationMs, live }) {
  const step = document.createElement('div');
  step.className = 'step';
  step.dataset.callId = callId;
  step.dataset.status = status;

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'step-head';
  head.setAttribute('aria-expanded', 'false');
  head.innerHTML = `
    <span class="step-num">${pad2(index)}</span>
    <span class="step-icon">${icon(toolIcon(name))}</span>
    <span class="step-name"></span>
    <span class="step-summary"></span>
    <span class="step-status"></span>
    <svg class="icon step-chevron"><use href="#i-chevron"/></svg>
  `;
  head.querySelector('.step-name').textContent = name;
  head.querySelector('.step-summary').textContent = summarizeArgs(name, args);
  head.querySelector('.step-summary').title = formatArgs(args);

  const body = document.createElement('div');
  body.className = 'step-body';
  body.hidden = true;
  const argsBlock = document.createElement('div');
  argsBlock.className = 'step-block';
  argsBlock.innerHTML = `<div class="step-block-head"><span>参数</span><button type="button" class="copy-btn" data-copy="args">复制</button></div><pre class="step-args"></pre>`;
  argsBlock.querySelector('.step-args').textContent = formatArgs(args);
  const outBlock = document.createElement('div');
  outBlock.className = 'step-block';
  outBlock.innerHTML = `<div class="step-block-head"><span>输出</span><button type="button" class="copy-btn" data-copy="output">复制</button></div><pre class="step-output"></pre>`;
  const outPre = outBlock.querySelector('.step-output');
  outPre.textContent = output || '';
  if (!output) outPre.classList.add('empty');
  body.append(argsBlock, outBlock);

  head.addEventListener('click', () => {
    step.dataset.userToggled = '1';
    if (step.classList.contains('open')) collapseStep(step);
    else openStep(step);
  });
  argsBlock.querySelector('.copy-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(argsBlock.querySelector('.step-args').textContent);
  });
  outBlock.querySelector('.copy-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    copyText(outPre.textContent);
  });

  step.append(head, body);
  setStepStatus(step, status, durationMs);
  if (status === 'running' || status === 'error' || status === 'denied') openStep(step);
  void live;
  return step;
}

function openStep(step) {
  step.classList.add('open');
  const body = step.querySelector('.step-body');
  if (body) body.hidden = false;
  step.querySelector('.step-head')?.setAttribute('aria-expanded', 'true');
}

function collapseStep(step) {
  step.classList.remove('open');
  const body = step.querySelector('.step-body');
  if (body) body.hidden = true;
  step.querySelector('.step-head')?.setAttribute('aria-expanded', 'false');
}

function setStepStatus(step, status, durationMs) {
  step.dataset.status = status;
  const el = step.querySelector('.step-status');
  if (!el) return;
  el.dataset.status = status;
  el.innerHTML = '';
  if (status === 'running') {
    const sp = document.createElement('span');
    sp.className = 'spinner';
    el.appendChild(sp);
  }
  const label = STATUS_LABEL[status] || status;
  const dur = durationMs ? ` ${formatDur(durationMs)}` : '';
  el.appendChild(document.createTextNode(label + dur));
}

/* ───────── streaming ───────── */
function startStreaming() {
  const tl = $('#timeline');
  const hero = tl.querySelector('.hero');
  if (hero) hero.remove();
  if (state.stream) {
    state.stream.turn.remove();
    state.stream = null;
  }
  const turn = document.createElement('div');
  turn.className = 'turn assistant-turn';
  turn.innerHTML = '<div class="turn-body"><div class="prose streaming"></div></div>';
  const body = turn.querySelector('.turn-body');
  const prose = body.querySelector('.prose');
  prose.innerHTML = '<span class="cursor"></span>';
  tl.appendChild(turn);
  state.stream = { turn, body, prose, raw: '' };
  scrollBottom(true);
}

function updateStreamingHtml() {
  if (!state.stream) return;
  const near = isNearBottom($('#timeline'));
  state.stream.prose.innerHTML = renderMarkdown(state.stream.raw) + '<span class="cursor"></span>';
  if (near) scrollBottom(true);
}

function finalizeAssistant(message) {
  const stream = state.stream;
  if (message.notice) {
    if (stream) stream.turn.remove();
    state.stream = null;
    appendNotice(message.content || '', 'warn');
    scrollBottom(true);
    return;
  }
  let body;
  if (stream) {
    stream.prose.classList.remove('streaming');
    stream.prose.innerHTML = renderMarkdown(message.content || '');
    body = stream.body;
    if (message.cancelled) {
      const tag = document.createElement('span');
      tag.className = 'cancelled-tag';
      tag.textContent = '已取消';
      body.appendChild(tag);
    }
    state.stream = null;
  } else {
    const turn = document.createElement('div');
    turn.className = 'turn assistant-turn';
    turn.innerHTML = '<div class="turn-body"></div>';
    body = turn.querySelector('.turn-body');
    if (message.content) {
      const prose = document.createElement('div');
      prose.className = 'prose';
      prose.innerHTML = renderMarkdown(message.content);
      body.appendChild(prose);
    }
    $('#timeline').appendChild(turn);
  }
  if (message.toolCalls?.length) {
    const list = document.createElement('div');
    list.className = 'tool-list';
    message.toolCalls.forEach((tc) => {
      state.timelineSeq += 1;
      const step = createStep({
        index: state.timelineSeq,
        callId: tc.id,
        name: tc.name,
        args: tc.arguments,
        status: 'queued',
        output: '',
        live: true,
      });
      list.appendChild(step);
      state.stepEls.set(tc.id, step);
    });
    body.appendChild(list);
  }
  scrollBottom(true);
}

/* ───────── inspector ───────── */
function setInspectorState(runState, label) {
  const el = $('#inspector-state');
  if (el) el.textContent = label;
}
function renderStepsInspector(steps) {
  const list = $('#steps-list');
  const empty = $('#steps-empty');
  list.innerHTML = '';
  if (!steps || !steps.length) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  for (const s of steps) {
    const li = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'ins-num';
    num.textContent = pad2(s.index);
    const name = document.createElement('span');
    name.className = 'ins-name';
    name.textContent = s.name;
    const st = document.createElement('span');
    st.className = 'ins-state';
    st.dataset.status = s.status;
    st.textContent = (STATUS_LABEL[s.status] || s.status) + (s.durationMs ? ` ${formatDur(s.durationMs)}` : '');
    const sum = document.createElement('span');
    sum.className = 'ins-summary';
    sum.textContent = s.summary || '';
    li.append(num, name, st, sum);
    list.appendChild(li);
  }
}

function renderTodos() {
  const list = $('#todos-list');
  const empty = $('#todos-empty');
  list.innerHTML = '';
  const todos = state.todos || [];
  if (!todos.length) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  for (const t of todos) {
    const li = document.createElement('li');
    li.dataset.status = t.status;
    const box = document.createElement('span');
    box.className = 'todo-box';
    box.textContent = t.status === 'done' ? '✓' : t.status === 'in_progress' ? '·' : '';
    const label = document.createElement('span');
    label.textContent = t.content;
    li.append(box, label);
    list.appendChild(li);
  }
}

function updateContext() {
  if (!state.config) return;
  const active = state.config.providers.active;
  const cfg = state.config.providers[active];
  $('#ctx-workspace').textContent = state.workspace;
  $('#ctx-workspace').title = state.workspace;
  $('#ctx-model').textContent = `${providerLabel(active)} / ${cfg.model || '未选择'}`;
  const osName = state.platform === 'win32' ? 'Windows' : state.platform === 'linux' ? 'Linux' : state.platform;
  $('#ctx-platform').textContent = osName;
  $('#workspace-label').textContent = (state.workspace || '').split(/[\\/]/).filter(Boolean).pop() || state.workspace;
  $('#workspace-label').title = state.workspace;
}

/* ───────── provider / models ───────── */
function setRunStatus(key, text) {
  const el = $('#run-status');
  if (!el) return;
  el.dataset.state = key;
  $('#run-status-text').textContent = text;
}

function renderProviderState() {
  if (!state.config) return;
  const active = state.config.providers.active;
  const cfg = state.config.providers[active];
  $('#provider-name').textContent = providerLabel(active);
  $('#provider-dot').dataset.state = state.providerState;
  updateOfflineBanner();
  if (!state.running && state.providerState !== 'checking') {
    setRunStatus('idle', state.providerOk ? '就绪' : '服务未连接');
  }
  updateContext();
  updateHeroSetup();
}

function updateOfflineBanner() {
  if (!state.config) return;
  const banner = $('#offline-banner');
  if (!banner) return;
  const active = state.config.providers.active;
  const hasHero = !!document.querySelector('#timeline .hero');
  const offline = state.providerState === 'offline';
  banner.hidden = !offline || hasHero;
  if (offline && !hasHero) {
    $('#offline-title').textContent = `${providerLabel(active)} 未连接`;
    const cfg = state.config.providers[active];
    $('#offline-detail').textContent = state.probeError || cfg.url;
  }
}

function renderModelSelect() {
  const sel = $('#model-select');
  sel.innerHTML = '';
  const active = state.config.providers.active;
  const selected = state.config.providers[active].model || '';
  if (!state.models.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = state.providerState === 'checking' ? '检测中…' : '未检测到模型';
    sel.appendChild(opt);
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const m of state.models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.parameters ? `${m.id} · ${m.parameters}` : m.id;
    sel.appendChild(opt);
  }
  if (selected && !state.models.some((m) => m.id === selected)) {
    const opt = document.createElement('option');
    opt.value = selected;
    opt.textContent = `${selected}（未在列表中）`;
    sel.appendChild(opt);
  }
  sel.value = selected || state.models[0].id;
}

async function probeActive({ silent = false } = {}) {
  const active = state.config.providers.active;
  state.providerState = 'checking';
  state.probeError = '';
  renderProviderState();
  const sel = $('#model-select');
  if (sel) sel.disabled = true;
  let res;
  try {
    res = await window.phaethon.probe(active);
  } catch (e) {
    res = { ok: false, error: e.message, models: [], url: state.config.providers[active].url };
  }
  state.probeCache[active] = res;
  state.providerState = res.ok ? 'ok' : 'offline';
  state.providerOk = !!res.ok;
  state.models = res.models || [];
  state.probeError = res.error || '';
  state.probeUrl = res.url || state.config.providers[active].url;
  if (res.ok) {
    const current = state.config.providers[active].model;
    if (state.models.length && (!current || !state.models.some((m) => m.id === current))) {
      const saved = await window.phaethon.updateConfig({ providers: { [active]: { model: state.models[0].id } } });
      state.config = saved;
    }
  }
  renderModelSelect();
  renderProviderState();
  if (!res.ok && !silent) toast(`${providerLabel(active)} 连接失败`);
}

/* ───────── composer / run status ───────── */
function updateComposer() {
  const send = $('#send-btn');
  const stop = $('#stop-btn');
  const input = $('#input');
  if (state.running) {
    send.hidden = true;
    stop.hidden = false;
    stop.disabled = state.stopping;
  } else {
    send.hidden = false;
    stop.hidden = true;
    send.disabled = !input.value.trim();
  }
}

function autoResize() {
  const input = $('#input');
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
}

async function sendPrompt(text) {
  const content = String(text || '').trim();
  if (!content) return;
  if (state.running) {
    toast('当前任务仍在执行');
    return;
  }
  if (!state.conv) await createConversation();
  const active = state.config.providers.active;
  if (!state.providerOk) {
    toast(`${providerLabel(active)} 未连接，请先在设置中检测服务`);
    return;
  }
  if (!state.config.providers[active].model) {
    toast('请先选择模型');
    return;
  }
  const input = $('#input');
  input.value = '';
  autoResize();
  state.running = true;
  state.stopping = false;
  updateComposer();
  setRunStatus('running', '提交任务…');
  const res = await window.phaethon.send(state.conv.id, content);
  if (!res.ok) {
    state.running = false;
    state.stopping = false;
    updateComposer();
    input.value = content;
    autoResize();
    setRunStatus('idle', state.providerOk ? '就绪' : '未连接');
    toast(res.error || '发送失败');
  }
}

/* ───────── permission dialog ───────── */
function showPermission(req) {
  state.pendingPerm = req;
  $('#perm-title').textContent = req.title || '需要授权';
  $('#perm-sub').textContent = req.tool ? `工具 ${req.tool} 请求执行以下操作` : 'Agent 请求执行以下操作';
  $('#perm-detail').textContent = req.detail || '';
  $('#perm-hint').textContent = req.hint || '';
  const sessionBtn = $('#perm-session');
  sessionBtn.hidden = !req.sessionable;
  sessionBtn.textContent = req.sessionLabel || '本会话总是允许';
  const dlg = $('#perm-dialog');
  if (!dlg.open) dlg.showModal();
  $('#perm-allow').focus();
}

async function respondPermission(decision) {
  const req = state.pendingPerm;
  if (!req) return;
  state.pendingPerm = null;
  const dlg = $('#perm-dialog');
  if (dlg.open) dlg.close();
  await window.phaethon.respondPermission(req.id, decision);
  if (decision !== 'deny' && state.running) setRunStatus('running', '继续执行…');
}

/* ───────── settings ───────── */
function settingsDraftSection(providerId) {
  return state.settingsDraft.providers[providerId];
}

function fillModelSelectInSettings() {
  const sel = $('#s-model');
  const draft = settingsDraftSection(state.editingProvider);
  const cache = state.probeCache[state.editingProvider];
  const models = cache?.models || [];
  sel.innerHTML = '';
  if (!models.length) {
    const opt = document.createElement('option');
    opt.value = draft.model || '';
    opt.textContent = draft.model || '（未检测到模型，请先检测服务）';
    sel.appendChild(opt);
    sel.disabled = !draft.model;
    if (draft.model) sel.value = draft.model;
    return;
  }
  sel.disabled = false;
  let hasCurrent = false;
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.parameters ? `${m.id} · ${m.parameters}` : m.id;
    if (m.id === draft.model) hasCurrent = true;
    sel.appendChild(opt);
  }
  if (draft.model && !hasCurrent) {
    const opt = document.createElement('option');
    opt.value = draft.model;
    opt.textContent = `${draft.model}（当前）`;
    sel.appendChild(opt);
  }
  if (!draft.model && models.length) {
    draft.model = models[0].id;
  }
  sel.value = draft.model || models[0].id;
}

function setSettingsProbeStatus(stateKey, text) {
  const el = $('#s-probe-status');
  el.dataset.state = stateKey;
  $('#s-probe-text').textContent = text;
}

function populateProviderFields() {
  const draft = settingsDraftSection(state.editingProvider);
  document.querySelectorAll('#provider-tabs .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.provider === state.editingProvider);
    b.setAttribute('aria-selected', String(b.dataset.provider === state.editingProvider));
  });
  $('#s-url').value = draft.url || '';
  $('#s-temp').value = draft.temperature;
  $('#s-topp').value = draft.topP;
  $('#s-ctx').value = draft.contextLength;
  $('#s-strategy').value = draft.toolStrategy || 'auto';
  fillModelSelectInSettings();
  const cache = state.probeCache[state.editingProvider];
  if (cache) {
    if (cache.ok) setSettingsProbeStatus('ok', `已连接，发现 ${cache.models?.length || 0} 个模型${cache.latency ? ` (${cache.latency}ms)` : ''}`);
    else setSettingsProbeStatus('error', `未连接：${cache.error || '检测失败'}`);
  } else {
    setSettingsProbeStatus('idle', '尚未检测');
  }
}

function populateSettings() {
  const draft = state.settingsDraft;
  state.editingProvider = state.editingProvider || draft.providers.active;
  populateProviderFields();
  $('#s-web-enabled').checked = draft.tools.web !== false;
  $('#s-shell-enabled').checked = draft.tools.shell !== false;
  $('#s-search-engine').value = draft.web.engine || 'duckduckgo';
  $('#s-searxng').value = draft.web.searxngUrl || '';
  $('#s-proxy').value = draft.web.proxy || '';
  $('#s-proxy-all').checked = draft.web.proxyAll === true;
  $('#s-workspace').value = state.workspace;
  $('#s-cmd-policy').value = draft.permissions.commandPolicy || 'ask';
  $('#s-cmd-allowlist').value = draft.permissions.commandAllowlist || '';
  $('#allowlist-field').hidden = draft.permissions.commandPolicy !== 'allowlist';
  $('#s-max-iter').value = draft.agent.maxIterations;
  $('#s-tool-timeout').value = Math.round((Number(draft.agent.toolTimeout) || 60000) / 1000);
  document.querySelectorAll('#theme-seg .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeChoice === (draft.ui.theme || 'system'));
  });
}

async function probeForSettings(providerId, { showChecking = true } = {}) {
  const draft = state.settingsDraft;
  if (!draft) return;
  const isEditing = providerId === state.editingProvider;
  const url = isEditing ? $('#s-url').value.trim() : draft.providers[providerId].url;
  if (showChecking && isEditing) setSettingsProbeStatus('checking', '正在检测…');
  let res;
  try {
    res = await window.phaethon.probe(providerId, url);
  } catch (e) {
    res = { ok: false, error: e.message, models: [] };
  }
  state.probeCache[providerId] = res;
  if (!state.settingsDraft) return;
  const draftCfg = state.settingsDraft.providers[providerId];
  if (res.ok) {
    const models = res.models || [];
    if (!draftCfg.model || !models.some((m) => m.id === draftCfg.model)) {
      if (models.length) draftCfg.model = models[0].id;
    }
  }
  if (providerId === state.editingProvider) {
    if (res.ok) setSettingsProbeStatus('ok', `已连接，发现 ${res.models?.length || 0} 个模型${res.latency ? ` (${res.latency}ms)` : ''}`);
    else setSettingsProbeStatus('error', `未连接：${res.error || '检测失败'}`);
    fillModelSelectInSettings();
  }
  // If this is the active provider, keep background model list in sync for the main window too.
  if (providerId === state.config.providers.active && providerId === state.editingProvider) {
    /* applied after save */
  }
}

function openSettings({ provider } = {}) {
  state.settingsDraft = JSON.parse(JSON.stringify(state.config));
  state.editingProvider = provider || state.config.providers.active;
  populateSettings();
  const dlg = $('#settings-dialog');
  if (!dlg.open) dlg.showModal();
  probeForSettings(state.editingProvider);
  const other = state.editingProvider === 'ollama' ? 'llamacpp' : 'ollama';
  probeForSettings(other, { showChecking: false });
}

function collectSettings() {
  const draft = state.settingsDraft;
  const p = draft.providers[state.editingProvider];
  p.url = $('#s-url').value.trim() || p.url;
  p.temperature = clampNum($('#s-temp').value, 0, 2, 0.3);
  p.topP = clampNum($('#s-topp').value, 0, 1, 0.9);
  p.contextLength = Math.round(clampNum($('#s-ctx').value, 512, 1048576, 8192));
  p.toolStrategy = $('#s-strategy').value;
  p.model = $('#s-model').value || p.model;
  draft.tools.web = $('#s-web-enabled').checked;
  draft.tools.shell = $('#s-shell-enabled').checked;
  draft.web.engine = $('#s-search-engine').value;
  draft.web.searxngUrl = $('#s-searxng').value.trim() || draft.web.searxngUrl;
  draft.web.proxy = $('#s-proxy').value.trim();
  draft.web.proxyAll = $('#s-proxy-all').checked;
  draft.permissions.commandPolicy = $('#s-cmd-policy').value;
  draft.permissions.commandAllowlist = $('#s-cmd-allowlist').value;
  draft.agent.maxIterations = Math.round(clampNum($('#s-max-iter').value, 1, 50, 12));
  draft.agent.toolTimeout = Math.round(clampNum($('#s-tool-timeout').value, 5, 600, 60)) * 1000;
  return draft;
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function proxyInputError(raw) {
  if (!raw) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `socks5://${raw}`;
  let u;
  try {
    u = new URL(candidate);
  } catch {
    return '代理地址格式无效，示例：socks5://127.0.0.1:9050';
  }
  if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(u.protocol)) {
    return '仅支持 socks5:// 或 http:// 代理';
  }
  if (!u.hostname) return '代理地址缺少主机，示例：socks5://127.0.0.1:9050';
  return '';
}

async function saveSettings() {
  if (!state.settingsDraft) return;
  const draft = collectSettings();
  const proxyErr = proxyInputError(draft.web.proxy);
  if (proxyErr) {
    toast(proxyErr);
    $('#s-proxy').focus();
    return;
  }
  let saved;
  try {
    saved = await window.phaethon.updateConfig(draft);
  } catch (e) {
    toast(`保存失败：${e.message}`);
    return;
  }
  state.config = saved;
  state.settingsDraft = null;
  $('#settings-dialog').close();
  applyTheme(saved.ui.theme);
  applyInspector(saved.ui.inspector !== false);
  updateContext();
  await probeActive({ silent: true });
  toast('设置已保存');
}

/* ───────── event handling ───────── */
function handleEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'conversation:updated') {
    const meta = ev.conversation;
    const found = state.conversations.find((c) => c.id === meta.id);
    if (found) Object.assign(found, meta);
    else state.conversations.unshift(meta);
    if (state.conv && state.conv.id === meta.id) {
      state.conv.title = meta.title;
      state.conv.updatedAt = meta.updatedAt;
    }
    renderConvList();
    if (state.conv && state.conv.id === meta.id) updateHeader();
    return;
  }
  if (ev.conversationId && ev.conversationId !== state.activeId) {
    if (ev.type === 'run:end') refreshConversations();
    return;
  }

  switch (ev.type) {
    case 'user_message': {
      if ($('#timeline .hero')) $('#timeline').innerHTML = '';
      appendUserMessage(ev.message.content || '');
      scrollBottom(true);
      break;
    }
    case 'run:start': {
      state.running = true;
      state.stopping = false;
      state.runSteps = [];
      state.runStepSeq = 0;
      state.stream = null;
      renderStepsInspector([]);
      setRunStatus('running', '思考中');
      setInspectorState('running', '运行中');
      updateComposer();
      break;
    }
    case 'run:status': {
      if (state.pendingPerm) break;
      if (ev.phase === 'thinking') setRunStatus('running', ev.ranTool ? '思考中' : `思考中 · 第 ${ev.iteration} 步`);
      break;
    }
    case 'assistant:start': {
      startStreaming();
      break;
    }
    case 'assistant:delta': {
      if (!state.stream) break;
      state.stream.raw += ev.delta || '';
      updateStreamingHtml();
      break;
    }
    case 'assistant:replace': {
      if (!state.stream) break;
      state.stream.raw = ev.content || '';
      updateStreamingHtml();
      break;
    }
    case 'assistant:discard': {
      if (state.stream) {
        state.stream.turn.remove();
        state.stream = null;
      }
      break;
    }
    case 'assistant:done': {
      finalizeAssistant(ev.message || {});
      break;
    }
    case 'tool:start': {
      const callId = ev.callId;
      let step = state.stepEls.get(callId);
      if (!step) {
        const list = document.createElement('div');
        list.className = 'tool-list';
        const tl = $('#timeline');
        const stepEl = createStep({
          index: state.runStepSeq + 1,
          callId,
          name: ev.name,
          args: ev.args,
          status: 'queued',
          output: '',
          live: true,
        });
        list.appendChild(stepEl);
        tl.appendChild(list);
        state.stepEls.set(callId, stepEl);
        step = stepEl;
      }
      step.dataset.status = 'running';
      const sum = step.querySelector('.step-summary');
      sum.textContent = ev.summary || summarizeArgs(ev.name, ev.args);
      sum.title = formatArgs(ev.args);
      step.querySelector('.step-args').textContent = formatArgs(ev.args);
      setStepStatus(step, 'running');
      if (!step.dataset.userToggled) openStep(step);
      state.runStepSeq += 1;
      state.runSteps.push({
        index: state.runStepSeq,
        callId,
        name: ev.name,
        summary: ev.summary || summarizeArgs(ev.name, ev.args),
        status: 'running',
        durationMs: null,
      });
      renderStepsInspector(state.runSteps);
      if (!state.pendingPerm) setRunStatus('running', `执行 ${ev.name}`);
      scrollBottom(false);
      break;
    }
    case 'tool:output': {
      const step = state.stepEls.get(ev.callId);
      if (!step) break;
      const pre = step.querySelector('.step-output');
      if (!pre) break;
      const outBody = pre;
      const stick = outBody.scrollHeight - outBody.scrollTop - outBody.clientHeight < 40;
      pre.classList.remove('empty');
      pre.textContent += ev.chunk || '';
      if (stick) outBody.scrollTop = outBody.scrollHeight;
      break;
    }
    case 'tool:end': {
      const step = state.stepEls.get(ev.callId);
      if (step) {
        let status = ev.cancelled ? 'cancelled' : ev.ok ? 'done' : ev.meta?.denied ? 'denied' : 'error';
        setStepStatus(step, status, ev.durationMs);
        const pre = step.querySelector('.step-output');
        pre.textContent = ev.output || '';
        pre.classList.toggle('empty', !ev.output);
        pre.dataset.error = String(!ev.ok);
        if (!ev.ok) openStep(step);
        else if (!step.dataset.userToggled) collapseStep(step);
      }
      const ins = state.runSteps.find((s) => s.callId === ev.callId);
      if (ins) {
        ins.status = ev.cancelled ? 'cancelled' : ev.ok ? 'done' : ev.meta?.denied ? 'denied' : 'error';
        ins.durationMs = ev.durationMs || null;
        renderStepsInspector(state.runSteps);
      }
      break;
    }
    case 'permission:request': {
      showPermission(ev.request);
      setRunStatus('running', '等待你的授权');
      break;
    }
    case 'permission:resolved': {
      if (state.pendingPerm && state.pendingPerm.id === ev.id) {
        state.pendingPerm = null;
        const dlg = $('#perm-dialog');
        if (dlg.open) dlg.close();
      }
      break;
    }
    case 'todos:update': {
      state.todos = ev.todos || [];
      if (state.conv) state.conv.todos = state.todos;
      renderTodos();
      break;
    }
    case 'run:end': {
      onRunEnd(ev);
      break;
    }
    default:
      break;
  }
}

function onRunEnd(ev) {
  state.running = false;
  state.stopping = false;
  if (state.stream) {
    state.stream.turn.remove();
    state.stream = null;
  }
  if (state.pendingPerm) {
    state.pendingPerm = null;
    const dlg = $('#perm-dialog');
    if (dlg.open) dlg.close();
  }
  updateComposer();
  const map = {
    done: ['done', '已完成', '已完成'],
    cancelled: ['idle', '已取消', '已取消'],
    limit: ['idle', '达到步数上限', '已停止'],
    error: ['error', '执行出错', '出错'],
  };
  const [key, text, insText] = map[ev.status] || ['idle', '就绪', '空闲'];
  setRunStatus(key, text);
  setInspectorState(ev.status, insText);
  if (ev.status === 'error') {
    const tl = $('#timeline');
    const notice = document.createElement('div');
    notice.className = 'notice notice-error';
    notice.innerHTML = `${icon('alert')}<div class="notice-body"><p class="notice-title">模型调用失败</p><p class="notice-text"></p><p class="notice-text"></p><div class="notice-actions"><button type="button" class="btn btn-outline" data-act="settings">打开设置</button><button type="button" class="btn btn-ghost" data-act="probe">重新检测</button></div></div>`;
    const texts = notice.querySelectorAll('.notice-text');
    texts[0].textContent = ev.error || '未知错误';
    texts[1].textContent = ev.hint || '';
    if (!ev.hint) texts[1].remove();
    notice.querySelector('[data-act="settings"]').addEventListener('click', () => openSettings());
    notice.querySelector('[data-act="probe"]').addEventListener('click', () => probeActive());
    tl.appendChild(notice);
    scrollBottom(true);
  }
  refreshConversations();
}

/* ───────── wiring ───────── */
function bindEvents() {
  $('#new-task').addEventListener('click', () => createConversation());
  $('#settings-btn').addEventListener('click', () => openSettings());
  $('#workspace-btn').addEventListener('click', async () => {
    const chosen = await window.phaethon.pickWorkspace();
    if (!chosen) return;
    state.workspace = chosen;
    state.config.permissions.workspace = chosen;
    updateContext();
    if (state.settingsDraft) {
      state.settingsDraft.permissions.workspace = chosen;
      const input = $('#s-workspace');
      if (input) input.value = chosen;
    }
    toast('工作区已更新');
  });
  $('#provider-pill').addEventListener('click', () => openSettings({ provider: state.config.providers.active }));
  $('#theme-btn').addEventListener('click', async () => {
    const current = document.documentElement.dataset.theme;
    const next = current === 'dark' ? 'light' : 'dark';
    const saved = await window.phaethon.updateConfig({ ui: { theme: next } });
    state.config = saved;
    applyTheme(next);
  });
  $('#inspector-btn').addEventListener('click', async () => {
    const showing = !$('#inspector').hidden;
    applyInspector(!showing);
    const saved = await window.phaethon.updateConfig({ ui: { inspector: !showing } });
    state.config = saved;
  });
  $('#model-select').addEventListener('change', async (e) => {
    const active = state.config.providers.active;
    const saved = await window.phaethon.updateConfig({ providers: { [active]: { model: e.target.value } } });
    state.config = saved;
    updateContext();
  });

  const input = $('#input');
  input.addEventListener('input', () => {
    autoResize();
    if (!state.running) updateComposer();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!state.running) $('#composer').requestSubmit();
    }
  });
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    sendPrompt(input.value);
  });
  $('#stop-btn').addEventListener('click', async () => {
    if (!state.running || state.stopping) return;
    state.stopping = true;
    updateComposer();
    setRunStatus('running', '正在停止…');
    await window.phaethon.cancel(state.activeId);
  });
  $('#offline-retry').addEventListener('click', () => probeActive());
  $('#offline-settings').addEventListener('click', () => openSettings({ provider: state.config.providers.active }));

  $('#timeline').addEventListener('click', (e) => {
    const link = e.target.closest('a[data-href]');
    if (link) {
      e.preventDefault();
      window.phaethon.openExternal(link.dataset.href);
    }
  });

  // Settings dialog events
  $('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
  $('#settings-cancel').addEventListener('click', () => $('#settings-dialog').close());
  $('#settings-save').addEventListener('click', saveSettings);
  $('#settings-dialog').addEventListener('cancel', (e) => {
    e.preventDefault();
    $('#settings-dialog').close();
  });
  $('#settings-dialog').addEventListener('close', () => {
    if (state.settingsDraft) {
      state.settingsDraft = null;
      applyTheme(state.config.ui.theme);
    }
  });
  $('#settings-dialog').addEventListener('click', (e) => {
    if (e.target === $('#settings-dialog')) $('#settings-dialog').close();
  });

  document.querySelectorAll('#provider-tabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.settingsDraft) return;
      state.editingProvider = btn.dataset.provider;
      populateProviderFields();
      const cache = state.probeCache[state.editingProvider];
      if (!cache) probeForSettings(state.editingProvider, { showChecking: true });
    });
  });

  const draftProvider = () => state.settingsDraft.providers[state.editingProvider];
  $('#s-url').addEventListener('input', () => {
    if (!state.settingsDraft) return;
    draftProvider().url = $('#s-url').value.trim();
  });
  $('#s-temp').addEventListener('input', () => {
    if (!state.settingsDraft) return;
    draftProvider().temperature = clampNum($('#s-temp').value, 0, 2, 0.3);
  });
  $('#s-topp').addEventListener('input', () => {
    if (!state.settingsDraft) return;
    draftProvider().topP = clampNum($('#s-topp').value, 0, 1, 0.9);
  });
  $('#s-ctx').addEventListener('input', () => {
    if (!state.settingsDraft) return;
    draftProvider().contextLength = Math.round(clampNum($('#s-ctx').value, 512, 1048576, 8192));
  });
  $('#s-strategy').addEventListener('change', () => {
    if (!state.settingsDraft) return;
    draftProvider().toolStrategy = $('#s-strategy').value;
  });
  $('#s-model').addEventListener('change', () => {
    if (!state.settingsDraft) return;
    draftProvider().model = $('#s-model').value;
  });
  $('#s-probe-btn').addEventListener('click', () => probeForSettings(state.editingProvider));
  $('#s-pick-workspace').addEventListener('click', async () => {
    const chosen = await window.phaethon.pickWorkspace();
    if (!chosen) return;
    state.workspace = chosen;
    state.config.permissions.workspace = chosen;
    if (state.settingsDraft) state.settingsDraft.permissions.workspace = chosen;
    $('#s-workspace').value = chosen;
    updateContext();
  });
  $('#s-cmd-policy').addEventListener('change', () => {
    $('#allowlist-field').hidden = $('#s-cmd-policy').value !== 'allowlist';
  });
  document.querySelectorAll('#theme-seg .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.settingsDraft) return;
      state.settingsDraft.ui.theme = btn.dataset.themeChoice;
      document.querySelectorAll('#theme-seg .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      applyTheme(btn.dataset.themeChoice);
    });
  });

  // Permission dialog
  $('#perm-deny').addEventListener('click', () => respondPermission('deny'));
  $('#perm-allow').addEventListener('click', () => respondPermission('allow'));
  $('#perm-session').addEventListener('click', () => respondPermission('allow_session'));
  $('#perm-dialog').addEventListener('cancel', (e) => {
    e.preventDefault();
    respondPermission('deny');
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.themePref === 'system') applyTheme('system');
  });

  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    if (e.key.toLowerCase() === 'n') {
      e.preventDefault();
      createConversation();
    } else if (e.key === ',') {
      e.preventDefault();
      if (!$('#settings-dialog').open) openSettings();
    }
  });
  window.addEventListener('resize', () => {
    if (!state.config) return;
    applyInspector(state.config.ui.inspector !== false);
  });
}

async function init() {
  bindEvents();
  window.phaethon.onEvent(handleEvent);
  const boot = await window.phaethon.bootstrap();
  state.config = boot.config;
  state.workspace = boot.workspace;
  state.platform = boot.platform;
  state.version = boot.version;
  state.conversations = boot.conversations || [];
  applyTheme(state.config.ui.theme);
  applyInspector(state.config.ui.inspector !== false);
  updateContext();
  renderConvList();
  if (state.conversations.length) {
    await openConversation(state.conversations[0].id);
  } else {
    await createConversation();
  }
  updateComposer();
  await probeActive({ silent: true });
  if (state.conv && !state.conv.messages.length) updateHeroSetup();
}

init().catch((err) => {
  console.error(err);
  document.body.textContent = `Phaethon 启动失败：${err.message}`;
});
