'use strict';
// Reads host aliases from ~/.ssh/config (and files it Includes).
// Only the config file is read here, never a private key.
const fs = require('fs');
const os = require('os');
const path = require('path');

const SSH_DIR = path.join(os.homedir(), '.ssh');
const CONFIG_PATH = path.join(SSH_DIR, 'config');

function expandHome(p) {
  if (!p) return p;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(1));
  return p;
}

function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^\\\\/]*').replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

function resolveInclude(pattern) {
  let p = expandHome(pattern);
  if (!path.isAbsolute(p)) p = path.join(SSH_DIR, p);
  const dir = path.dirname(p);
  const base = path.basename(p);
  if (!/[*?]/.test(base)) return fs.existsSync(p) ? [p] : [];
  try {
    const rx = globToRegex(base);
    return fs.readdirSync(dir).filter((f) => rx.test(f)).sort().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function parseFile(file, hosts, seen, depth) {
  if (depth > 5 || seen.has(file)) return;
  seen.add(file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  let current = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)\s*(?:=|\s)\s*(.+)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].replace(/^"(.*)"$/, '$1').trim();
    if (key === 'host') {
      current = value.split(/\s+/).filter((a) => !/[*?!]/.test(a)).map((alias) => {
        let h = hosts.get(alias);
        if (!h) {
          h = { alias, hostName: '', user: '', port: '', identityFile: '' };
          hosts.set(alias, h);
        }
        return h;
      });
    } else if (key === 'match') {
      current = [];
    } else if (key === 'include') {
      for (const pat of value.split(/\s+/)) {
        for (const f of resolveInclude(pat)) parseFile(f, hosts, seen, depth + 1);
      }
    } else {
      // First value wins, as in ssh itself.
      for (const h of current) {
        if (key === 'hostname' && !h.hostName) h.hostName = value;
        if (key === 'user' && !h.user) h.user = value;
        if (key === 'port' && !h.port) h.port = value;
        if (key === 'identityfile' && !h.identityFile) h.identityFile = expandHome(value);
      }
    }
  }
}

function readAliases() {
  const hosts = new Map();
  parseFile(CONFIG_PATH, hosts, new Set(), 0);
  return { path: CONFIG_PATH, exists: fs.existsSync(CONFIG_PATH), hosts: [...hosts.values()] };
}

module.exports = { readAliases, CONFIG_PATH };
