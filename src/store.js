'use strict';
// Profiles live in %APPDATA%\TunnelManager\profiles.json.
// Only key file *paths* are stored here, never key contents.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming'), 'TunnelManager');
const FILE = path.join(DATA_DIR, 'profiles.json');

function newId() {
  return crypto.randomBytes(5).toString('hex');
}

function clean(t) {
  const conn = t.conn || {};
  return {
    id: t.id || newId(),
    name: String(t.name || '').trim().slice(0, 60),
    conn: {
      mode: conn.mode === 'manual' ? 'manual' : 'alias',
      alias: String(conn.alias || ''),
      host: String(conn.host || '').trim(),
      user: String(conn.user || '').trim(),
      port: conn.port ? Number(conn.port) : '',
      keyPath: String(conn.keyPath || ''),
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

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { tunnels: (data.tunnels || []).map(clean), settings: cleanSettings(data.settings) };
  } catch (e) {
    if (e.code !== 'ENOENT' && fs.existsSync(FILE)) {
      // Keep a broken file instead of silently overwriting it.
      try {
        fs.copyFileSync(FILE, FILE + '.broken-' + Date.now());
      } catch {
        /* ignore */
      }
    }
    return { tunnels: [], settings: cleanSettings() };
  }
}

function save(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = JSON.stringify({ version: 1, settings: cleanSettings(data.settings), tunnels: data.tunnels.map(clean) }, null, 2);
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, FILE);
}

module.exports = { load, save, clean, newId, DATA_DIR, FILE };
