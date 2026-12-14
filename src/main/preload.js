'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('phaethon', {
  bootstrap: () => invoke('phaethon:bootstrap'),
  updateConfig: (patch) => invoke('phaethon:config:update', patch),
  pickWorkspace: () => invoke('phaethon:workspace:pick'),
  probe: (providerId, url) => invoke('phaethon:provider:probe', { providerId, url }),
  openExternal: (url) => invoke('phaethon:open-external', url),
  models: (providerId) => invoke('phaethon:provider:models', providerId),
  send: (conversationId, text) => invoke('phaethon:chat:send', { conversationId, text }),
  cancel: (conversationId) => invoke('phaethon:chat:cancel', conversationId),
  respondPermission: (id, decision) => invoke('phaethon:permission:respond', { id, decision }),
  listConversations: () => invoke('phaethon:conv:list'),
  getConversation: (id) => invoke('phaethon:conv:get', id),
  newConversation: () => invoke('phaethon:conv:new'),
  renameConversation: (id, title) => invoke('phaethon:conv:rename', { id, title }),
  deleteConversation: (id) => invoke('phaethon:conv:delete', id),
  onEvent: (callback) => {
    const listener = (_event, payload) => {
      try {
        callback(payload);
      } catch (err) {
        console.error('event handler failed', err);
      }
    };
    ipcRenderer.on('phaethon:event', listener);
    return () => ipcRenderer.removeListener('phaethon:event', listener);
  },
});
