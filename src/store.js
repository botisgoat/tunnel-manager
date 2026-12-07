'use strict';
// Tunnels, saved servers and settings live in %APPDATA%\TunnelManager\profiles.json.
// Only key file *paths* are stored here, never key contents.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming'), 'TunnelManager');
const FILE = path.join(DATA_DIR, 'profiles.json');
const NAME_RX = /^[A-Za-z0-9._-]{1,40}$/;

function newId() {
  return crypto.randomBytes(5).toString('hex');
}

// A server saved in the app: what ~/.ssh/config would hold for a Host alias.
function cleanServer(s = {}) {
  return {
    id: s.id || newId(),
    name: String(s.name || '').trim().slice(0, 40),
    host: String(s.host || '').trim(),
    user: String(s.user || '').trim(),
    port: s.port ? Number(s.port) : 22,
    keyPath: String(s.keyPath || ''),
    acceptNew: s.acceptNew !== false,
  };
}

function clean(t) {
  const conn = t.conn || {};
  const mode = ['alias', 'server', 'manual'].includes(conn.mode) ? conn.mode : 'alias';
  return {
    id: t.id || newId(),
    name: String(t.name || '').trim().slice(0, 60),
    conn: {
      mode,
      alias: mode === 'alias' ? String(conn.alias || '') : '',
      serverId: mode === 'server' ? String(conn.serverId || '') : '',
      // Optional key override for an alias; the key itself for a manual host.
      keyPath: mode === 'server' ? '' : String(conn.keyPath || ''),
      // Older 1.0 profiles kept the host inline ("manual"); load() turns
      // those into saved servers.
      host: mode === 'manual' ? String(conn.host || '').trim() : '',
      user: mode === 'manual' ? String(conn.user || '').trim() : '',
      port: mode === 'manual' && conn.port ? Number(conn.port) : '',
      acceptNew: conn.acceptNew !== false,
    },
    forwards: (t.forwards || []).map((f) => ({
      type: f.type === 'R' ? 'R' : 'L',
      localPort: Number(f.localPort),
      remotePort: Number(f.remotePort),
      target: String(f.target || '127.0.0.1').trim() || '127.0.0.1',
    })),
    autoReconnect: t.autoReconnect !== false,
    startOnLaunch: !!t.startOnLaunch,
  };
}

function cleanSettings(s = {}) {
  return { closeToTray: !!s.closeToTray, trayHintShown: !!s.trayHintShown };
}

// Turns inline hosts from 1.0 into saved servers, one per distinct host.
function migrate(data) {
  let changed = false;
  for (const t of data.tunnels) {
    const c = t.conn;
    if (c.mode !== 'manual') continue;
    let s = data.servers.find((x) => x.host === c.host && x.user === c.user && Number(x.port) === Number(c.port || 22) && x.keyPath === c.keyPath);
    if (!s) {
      let name = (c.host || 'server').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'server';
      for (let i = 2; data.servers.some((x) => x.name === name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
      s = cleanServer({ name, host: c.host, user: c.user, port: c.port || 22, keyPath: c.keyPath, acceptNew: c.acceptNew });
      data.servers.push(s);
    }
    t.conn = clean({ conn: { mode: 'server', serverId: s.id } }).conn;
    changed = true;
  }
  return changed;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const data = { tunnels: (raw.tunnels || []).map(clean), servers: (raw.servers || []).map(cleanServer), settings: cleanSettings(raw.settings) };
    if (migrate(data)) save(data);
    return data;
  } catch (e) {
    if (e.code !== 'ENOENT' && fs.existsSync(FILE)) {
      // Keep a broken file instead of silently overwriting it.
      try {
        fs.copyFileSync(FILE, FILE + '.broken-' + Date.now());
      } catch {
        /* ignore */
      }
    }
    return { tunnels: [], servers: [], settings: cleanSettings() };
  }
}

function save(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = JSON.stringify({ version: 2, settings: cleanSettings(data.settings), servers: data.servers.map(cleanServer), tunnels: data.tunnels.map(clean) }, null, 2);
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, FILE);
}

module.exports = { load, save, clean, cleanServer, newId, NAME_RX, DATA_DIR, FILE };
