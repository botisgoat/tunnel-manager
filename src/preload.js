'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('tm', {
  getState: () => ipcRenderer.invoke('state:get'),
  reloadAliases: () => ipcRenderer.invoke('aliases:reload'),
  save: (t) => ipcRenderer.invoke('tunnel:save', t),
  remove: (id) => ipcRenderer.invoke('tunnel:delete', id),
  start: (id) => ipcRenderer.invoke('tunnel:start', id),
  stop: (id) => ipcRenderer.invoke('tunnel:stop', id),
  copyCommand: (t) => ipcRenderer.invoke('tunnel:command', t),
  log: (id) => ipcRenderer.invoke('tunnel:log', id),
  saveServer: (s) => ipcRenderer.invoke('server:save', s),
  removeServer: (id) => ipcRenderer.invoke('server:delete', id),
  addAlias: (s) => ipcRenderer.invoke('alias:add', s),
  pickKey: () => ipcRenderer.invoke('key:pick'),
  exists: (p) => ipcRenderer.invoke('path:exists', p),
  openData: () => ipcRenderer.invoke('data:open'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  onSettings: on('app:settings'),
  onState: on('tunnel:state'),
  onLog: on('tunnel:log'),
  onCleaned: on('app:cleaned'),
});
