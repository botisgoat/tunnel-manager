'use strict';
const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, ipcMain, dialog, shell, clipboard, powerMonitor, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const store = require('./store');
const { readAliases, addAlias } = require('./sshconfig');
const { TunnelManager, commandLine, killOrphans, SSH_EXE } = require('./tunnels');

// Test runs (TM_TEST=1) get their own Electron profile, so they can run next
// to an installed copy, and they skip the orphan sweep, so they never stop
// that copy's tunnels.
const TEST = process.env.TM_TEST === '1';
if (TEST && process.env.TM_USER_DATA) app.setPath('userData', process.env.TM_USER_DATA);

// One instance only: two copies would fight over ports and the orphan sweep.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let tray = null;
  let quitting = false;
  const ASSETS = path.join(__dirname, 'assets');
  let data = store.load();
  let aliases = readAliases();
  let cleaned = [];
  const manager = new TunnelManager();

  const send = (channel, payload) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  const lastStatus = new Map();
  manager.on('state', (s) => {
    send('tunnel:state', s);
    notifyTrouble(s);
    lastStatus.set(s.id, s.status);
    updateTray();
  });
  manager.on('log', (l) => send('tunnel:log', l));

  function findTunnel(id) {
    return data.tunnels.find((t) => t.id === id);
  }

  // A tunnel that uses a saved server gets that server's details inline, in
  // the shape ssh.exe needs.
  function resolve(t) {
    if (t.conn.mode !== 'server') return t;
    const s = data.servers.find((x) => x.id === t.conn.serverId);
    const conn = s
      ? { mode: 'manual', host: s.host, user: s.user, port: s.port, keyPath: s.keyPath, acceptNew: s.acceptNew }
      : { mode: 'manual', host: '', user: '', port: '', keyPath: '', acceptNew: true };
    return { ...t, conn };
  }

  function startTunnel(t) {
    return manager.start(resolve(t), { aliases: aliases.hosts });
  }

  function snapshot() {
    return {
      tunnels: data.tunnels,
      servers: data.servers,
      states: Object.fromEntries(data.tunnels.map((t) => [t.id, manager.state(t.id)])),
      aliases: aliases.hosts,
      sshConfigPath: aliases.path,
      sshPath: SSH_EXE,
      sshFound: fs.existsSync(SSH_EXE),
      dataFile: store.FILE,
      settings: data.settings,
      version: app.getVersion(),
      cleaned,
    };
  }

  function createWindow() {
    nativeTheme.themeSource = 'dark';
    win = new BrowserWindow({
      width: 1180,
      height: 760,
      minWidth: 860,
      minHeight: 560,
      backgroundColor: '#1e1e2e',
      title: 'Tunnel Manager',
      icon: path.join(ASSETS, 'icon.png'),
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#11111b', symbolColor: '#a6adc8', height: 38 },
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setMenu(null);
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    win.once('ready-to-show', () => win.show());
    // Links never open inside the app.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.on('close', (e) => {
      if (quitting || !data.settings.closeToTray) return;
      // Keep the tunnels running and live on in the tray.
      e.preventDefault();
      win.hide();
      if (!data.settings.trayHintShown && tray) {
        tray.displayBalloon({ iconType: 'info', title: 'Tunnel Manager is still running', content: 'Your tunnels stay open. Use the tray icon to show the window or quit.' });
        data.settings.trayHintShown = true;
        store.save(data);
      }
    });
    win.on('closed', () => (win = null));
  }

  function showWindow() {
    if (!win) return createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function quit() {
    quitting = true;
    shutdown();
    app.quit();
  }

  const running = (st) => ['up', 'connecting', 'retrying', 'stopping'].includes(st.status);
  const LABEL = { up: 'up', connecting: 'connecting', retrying: 'reconnecting', failed: 'failed', stopped: 'stopped', stopping: 'stopping' };

  function trayIcon(name) {
    return nativeImage.createFromPath(path.join(ASSETS, `tray-${name}.png`));
  }

  function updateTray() {
    if (!tray) return;
    const states = data.tunnels.map((t) => manager.state(t.id).status);
    const up = states.filter((s) => s === 'up').length;
    const failed = states.filter((s) => s === 'failed').length;
    const busy = states.filter((s) => s === 'connecting' || s === 'retrying').length;
    const icon = failed ? 'failed' : busy ? 'busy' : up ? 'up' : 'idle';
    if (tray.iconName !== icon) {
      tray.setImage(trayIcon(icon));
      tray.iconName = icon;
    }
    const parts = [`${up} of ${data.tunnels.length} up`];
    if (busy) parts.push(`${busy} connecting`);
    if (failed) parts.push(`${failed} failed`);
    tray.tip = `Tunnel Manager: ${parts.join(', ')}`;
    tray.setToolTip(tray.tip);
    const items = data.tunnels.map((t) => {
      const st = manager.state(t.id);
      return {
        label: `${t.name}  (${LABEL[st.status] || st.status})`,
        type: 'checkbox',
        checked: running(st),
        enabled: st.status !== 'stopping',
        click: () => (running(manager.state(t.id)) ? manager.stop(t.id) : startTunnel(t)),
      };
    });
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `Tunnel Manager: ${parts.join(', ')}`, enabled: false },
      { type: 'separator' },
      ...(items.length ? items : [{ label: 'No tunnels yet', enabled: false }]),
      { type: 'separator' },
      { label: 'Start all', enabled: data.tunnels.some((t) => !running(manager.state(t.id))), click: () => data.tunnels.forEach((t) => { if (!running(manager.state(t.id))) startTunnel(t); }) },
      { label: 'Stop all', enabled: data.tunnels.some((t) => running(manager.state(t.id))), click: () => data.tunnels.forEach((t) => { if (running(manager.state(t.id))) manager.stop(t.id); }) },
      { type: 'separator' },
      { label: 'Show window', click: showWindow },
      { label: 'Keep running in the tray when the window closes', type: 'checkbox', checked: data.settings.closeToTray, click: (mi) => setSettings({ closeToTray: mi.checked }) },
      { type: 'separator' },
      { label: 'Quit and stop all tunnels', click: quit },
    ]));
  }

  function setSettings(patch) {
    Object.assign(data.settings, patch);
    store.save(data);
    send('app:settings', data.settings);
    updateTray();
    return data.settings;
  }

  // Tell the user when a tunnel breaks while they are not looking at the window.
  function notifyTrouble(s) {
    const prev = lastStatus.get(s.id);
    const dropped = prev === 'up' && s.status === 'retrying';
    const failed = s.status === 'failed' && prev && prev !== 'failed';
    if (!(dropped || failed) || (win && win.isVisible() && win.isFocused()) || !Notification.isSupported()) return;
    const t = findTunnel(s.id);
    if (!t) return;
    const n = new Notification({ title: dropped ? `${t.name} dropped` : `${t.name} failed`, body: dropped ? 'Reconnecting on its own.' : s.error || 'The tunnel stopped.', icon: path.join(ASSETS, 'icon.png'), silent: true });
    n.on('click', showWindow);
    n.show();
  }

  ipcMain.handle('state:get', () => snapshot());

  ipcMain.handle('aliases:reload', () => {
    aliases = readAliases();
    return aliases.hosts;
  });

  ipcMain.handle('tunnel:save', (_e, t) => {
    const clean = store.clean(t);
    const i = data.tunnels.findIndex((x) => x.id === clean.id);
    if (i >= 0) data.tunnels[i] = clean;
    else data.tunnels.push(clean);
    store.save(data);
    updateTray();
    return clean;
  });

  ipcMain.handle('tunnel:delete', (_e, id) => {
    manager.forget(id);
    data.tunnels = data.tunnels.filter((t) => t.id !== id);
    store.save(data);
    updateTray();
    return true;
  });

  ipcMain.handle('tunnel:start', (_e, id) => {
    const t = findTunnel(id);
    return t ? startTunnel(t) : null;
  });

  ipcMain.handle('tunnel:stop', (_e, id) => manager.stop(id));

  ipcMain.handle('tunnel:command', (_e, t) => {
    const cmd = commandLine(resolve(store.clean(t)));
    clipboard.writeText(cmd);
    return cmd;
  });

  ipcMain.handle('tunnel:log', (_e, id) => manager.state(id).log);

  ipcMain.handle('key:pick', async () => {
    // Returns the chosen path only. The key file itself is never opened.
    const sshDir = path.join(app.getPath('home'), '.ssh');
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose an SSH private key',
      defaultPath: fs.existsSync(sshDir) ? sshDir : app.getPath('home'),
      properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
      filters: [{ name: 'All files', extensions: ['*'] }],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle('settings:set', (_e, patch) => setSettings({ closeToTray: !!(patch && patch.closeToTray) }));
  ipcMain.handle('server:save', (_e, s) => {
    const clean = store.cleanServer(s);
    if (!store.NAME_RX.test(clean.name)) throw new Error('Use letters, numbers, dots, dashes or underscores for the server name.');
    if (data.servers.some((x) => x.id !== clean.id && x.name.toLowerCase() === clean.name.toLowerCase())) throw new Error(`A server named "${clean.name}" already exists.`);
    const i = data.servers.findIndex((x) => x.id === clean.id);
    if (i >= 0) data.servers[i] = clean;
    else data.servers.push(clean);
    store.save(data);
    return clean;
  });

  ipcMain.handle('server:delete', (_e, id) => {
    const users = data.tunnels.filter((t) => t.conn.mode === 'server' && t.conn.serverId === id);
    if (users.length) throw new Error(`Used by ${users.map((t) => `"${t.name}"`).join(', ')}. Change those tunnels first.`);
    data.servers = data.servers.filter((x) => x.id !== id);
    store.save(data);
    return true;
  });

  // Saves the server as a Host alias in ~/.ssh/config instead of in the app.
  ipcMain.handle('alias:add', (_e, s) => {
    const clean = store.cleanServer(s);
    if (!store.NAME_RX.test(clean.name)) throw new Error('Use letters, numbers, dots, dashes or underscores for the server name.');
    if (data.servers.some((x) => x.name.toLowerCase() === clean.name.toLowerCase())) throw new Error(`A server named "${clean.name}" is already saved in the app.`);
    addAlias(clean);
    aliases = readAliases();
    return aliases.hosts;
  });

  ipcMain.handle('path:exists', (_e, p) => !!p && fs.existsSync(p));
  ipcMain.handle('data:open', () => shell.showItemInFolder(store.FILE));

  function shutdown() {
    manager.stopAll();
  }

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.botisgoat.tunnelmanager');
    createWindow();
    tray = new Tray(trayIcon('idle'));
    tray.iconName = 'idle';
    tray.on('click', showWindow);
    updateTray();
    // Lets test/e2e.js read the tray state. Only set when the tests ask for it.
    if (TEST) global.__tmTray = () => ({ icon: tray.iconName, tip: tray.tip, runId: manager.runId });
    // Sweep ssh.exe tunnels a crashed earlier run left behind, then autostart.
    cleaned = TEST ? [] : await killOrphans(manager.runId);
    if (cleaned.length) send('app:cleaned', cleaned);
    for (const t of data.tunnels) if (t.startOnLaunch) startTunnel(t);
    powerMonitor.on('resume', () => manager.retryWaiting());
  });

  app.on('second-instance', showWindow);

  app.on('window-all-closed', quit);
  app.on('before-quit', () => {
    quitting = true;
    shutdown();
  });
  process.on('exit', shutdown);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      shutdown();
      process.exit(0);
    });
  }
}
