'use strict';
const { app, BrowserWindow, ipcMain, dialog, session, Menu, nativeTheme, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Config } = require('./config');
const { parseProxy } = require('./tools/net');
const { Store } = require('./store');
const { ProviderHub } = require('./providers');
const { PermissionManager } = require('./permissions');
const { createRegistry, ShellManager } = require('./tools');
const { AgentEngine } = require('./agent/engine');

let win = null;
let config;
let store;
let hub;
let pm;
let registry;
let engine;
let shellManager;
const pendingPermissions = new Map();

if (process.env.PHAETHON_USER_DATA) {
  app.setPath('userData', process.env.PHAETHON_USER_DATA);
}

function sendEvent(ev) {
  if (win && !win.isDestroyed()) win.webContents.send('phaethon:event', ev);
}

function askRenderer(request, signal) {
  if (!win || win.isDestroyed()) return Promise.resolve('deny');
  const id = `perm_${crypto.randomUUID().slice(0, 8)}`;
  return new Promise((resolve) => {
    const done = (decision) => {
      const entry = pendingPermissions.get(id);
      if (!entry) return;
      pendingPermissions.delete(id);
      entry.cleanup();
      resolve(decision);
    };
    const onAbort = () => {
      if (!pendingPermissions.has(id)) return;
      pendingPermissions.delete(id);
      signal?.removeEventListener('abort', onAbort);
      sendEvent({ type: 'permission:resolved', id, decision: 'cancel' });
      resolve('deny');
    };
    if (signal) {
      if (signal.aborted) {
        resolve('deny');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pendingPermissions.set(id, {
      resolve: done,
      cleanup: () => signal?.removeEventListener('abort', onAbort),
    });
    sendEvent({ type: 'permission:request', request: { ...request, id, sessionable: !!request.sessionKey } });
  });
}

function ensureWorkspace() {
  const dir = pm.workspaceRoot;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* surfaced when tools use it */
  }
  return dir;
}

function initCore() {
  const dataDir = app.getPath('userData');
  config = new Config(dataDir);
  store = new Store(dataDir);
  shellManager = new ShellManager();
  hub = new ProviderHub(config);
  pm = new PermissionManager({ getConfig: () => config.all(), ask: askRenderer });
  ensureWorkspace();
  registry = createRegistry({ pm, config: () => config.all(), shellManager });
  engine = new AgentEngine({
    config,
    store,
    hub,
    registry,
    permissions: pm,
    emit: sendEvent,
  });
  nativeTheme.themeSource = config.all().ui.theme || 'system';
}

function registerIpc() {
  ipcMain.handle('phaethon:bootstrap', () => ({
    config: config.all(),
    workspace: ensureWorkspace(),
    conversations: store.list(),
    platform: process.platform,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
  }));

  ipcMain.handle('phaethon:config:update', (_e, patch) => {
    if (!patch || typeof patch !== 'object') return config.all();
    const safe = {};
    for (const key of ['providers', 'tools', 'web', 'permissions', 'agent', 'ui']) {
      if (key in patch) safe[key] = patch[key];
    }
    if (safe.permissions && typeof safe.permissions.workspace === 'string') {
      safe.permissions.workspace = path.resolve(safe.permissions.workspace || pm.workspaceRoot);
    }
    if (safe.web && typeof safe.web.proxy === 'string') {
      safe.web.proxy = safe.web.proxy.trim();
      try {
        parseProxy(safe.web.proxy);
      } catch (err) {
        throw new Error(err.message);
      }
    }
    if (safe.ui?.theme) nativeTheme.themeSource = safe.ui.theme;
    config.update(safe);
    if (safe.permissions?.workspace !== undefined) ensureWorkspace();
    return config.all();
  });

  ipcMain.handle('phaethon:workspace:pick', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择工作区目录',
      defaultPath: pm.workspaceRoot,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const chosen = res.filePaths[0];
    config.update({ permissions: { workspace: chosen } });
    return chosen;
  });

  ipcMain.handle('phaethon:provider:probe', async (_e, payload) => {
    const id = (payload?.providerId || payload) === 'llamacpp' ? 'llamacpp' : 'ollama';
    const url = typeof payload?.url === 'string' && payload.url.trim() ? payload.url.trim() : undefined;
    return hub.probe(id, url);
  });

  ipcMain.handle('phaethon:open-external', async (_e, url) => {
    try {
      const u = new URL(String(url));
      if (!['http:', 'https:'].includes(u.protocol)) return false;
      await shell.openExternal(u.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('phaethon:provider:models', async (_e, providerId) => {
    try {
      return { ok: true, models: await hub.get(providerId).listModels() };
    } catch (e) {
      return { ok: false, error: e.message, models: [] };
    }
  });

  ipcMain.handle('phaethon:chat:send', async (_e, payload) => {
    try {
      const conversationId = String(payload?.conversationId || '');
      const text = String(payload?.text || '');
      if (!conversationId) return { ok: false, error: '缺少会话' };
      if (!text.trim()) return { ok: false, error: '请输入任务' };
      const info = await engine.start({ conversationId, text });
      return { ok: true, runId: info.runId };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('phaethon:chat:cancel', (_e, conversationId) => engine.cancel(conversationId));

  ipcMain.handle('phaethon:permission:respond', (_e, payload) => {
    const entry = pendingPermissions.get(payload?.id);
    if (!entry) return false;
    const decision = ['allow', 'allow_session', 'deny'].includes(payload.decision) ? payload.decision : 'deny';
    entry.resolve(decision);
    sendEvent({ type: 'permission:resolved', id: payload.id, decision });
    return true;
  });

  ipcMain.handle('phaethon:conv:list', () => store.list());
  ipcMain.handle('phaethon:conv:get', (_e, id) => store.get(String(id)));
  ipcMain.handle('phaethon:conv:new', () => store.create());
  ipcMain.handle('phaethon:conv:rename', (_e, { id, title }) => store.rename(String(id), title));
  ipcMain.handle('phaethon:conv:delete', (_e, id) => {
    engine.cancel(String(id));
    store.remove(String(id));
    return true;
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1000,
    minHeight: 640,
    show: false,
    title: 'Phaethon',
    backgroundColor: '#FBFAF6',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  win.on('closed', () => {
    win = null;
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    initCore();
    registerIpc();
    createWindow();
    if (!app.isPackaged && process.env.PHAETHON_E2E) {
      win.webContents.on('console-message', (_e, level, message) => {
        if (level >= 2) console.error('[renderer]', message);
      });
      win.webContents.once('did-finish-load', () => {
        const runner = require(path.resolve(process.env.PHAETHON_E2E));
        setTimeout(() => {
          runner({ win, app, config, store, hub, engine, registry }).catch((err) => {
            console.error('E2E failed:', err);
            app.exit(1);
          });
        }, 700);
      });
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    engine?.cancelAll();
    for (const rec of shellManager?.procs.values() || []) {
      if (rec.status === 'running') shellManager.kill(rec.id);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
