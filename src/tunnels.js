'use strict';
// Runs one ssh.exe per tunnel, watches its verbose output for status and
// reconnects when a connection drops. Pure Node: no Electron imports, so it
// can be tested on its own (test/backend-test.js).
const { spawn, spawnSync, execFile } = require('child_process');
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const { CONFIG_PATH } = require('./sshconfig');

const SSH_EXE = 'C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe';
const MARKER = 'TUNNEL_MANAGER_RUN';
const BASE_OPTS = [
  '-N',
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=30',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'ConnectTimeout=10',
];
const BACKOFF = [2, 4, 8, 15, 30]; // seconds
const LOG_LIMIT = 300;

// Errors that retrying will not fix: the user has to change something.
const PERMANENT = [
  /Permission denied/i,
  /Host key verification failed/i,
  /REMOTE HOST IDENTIFICATION HAS CHANGED/i,
  /no such identity/i,
  /Bad configuration option/i,
  /Bad (local|remote|dynamic) forwarding/i,
  /Bad port/i,
  /Address already in use/i,
  /cannot listen to port/i,
  /remote port forwarding failed/i,
  /Load key .*: (invalid format|No such file)/i,
  /Too many authentication failures/i,
];

const FRIENDLY = [
  [/Permission denied/i, 'The server rejected the key (permission denied).'],
  [/Host key verification failed/i, 'Host key not trusted. Connect once by hand, or allow new host keys for this tunnel.'],
  [/REMOTE HOST IDENTIFICATION HAS CHANGED/i, 'The server host key changed. Check known_hosts before trusting it.'],
  [/Address already in use|cannot listen to port/i, 'A local port is already in use by another program.'],
  [/remote port forwarding failed/i, 'The remote port is already taken on the server.'],
  [/Could not resolve hostname/i, 'Host name could not be resolved (offline or wrong host?).'],
  [/Connection timed out|Operation timed out/i, 'Connection timed out.'],
  [/Connection refused/i, 'Connection refused by the server.'],
  [/Connection reset|Broken pipe|Connection closed|Timeout, server .* not responding/i, 'Connection dropped.'],
  [/no such identity|Load key/i, 'The private key file could not be used.'],
  [/Network is unreachable|No route to host/i, 'Network unreachable.'],
];

function friendly(raw) {
  for (const [rx, text] of FRIENDLY) if (rx.test(raw)) return text;
  return raw;
}

function isPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function validate(profile, aliases) {
  const problems = [];
  if (!profile.name || !String(profile.name).trim()) problems.push('Give the tunnel a name.');
  const c = profile.conn || {};
  if (c.mode === 'alias') {
    if (!c.alias) problems.push('Choose a host alias.');
    else if (aliases && !aliases.some((a) => a.alias === c.alias)) problems.push(`Alias "${c.alias}" is not in ~/.ssh/config.`);
  } else {
    if (!c.host) problems.push('This tunnel has no server. Edit it and choose one.');
    if (c.port && !isPort(Number(c.port))) problems.push('SSH port must be 1 to 65535.');
  }
  // Only checks that the key file exists; its contents are never read.
  if (c.keyPath && !fs.existsSync(c.keyPath)) problems.push('The key file no longer exists at that path.');
  const fw = profile.forwards || [];
  if (!fw.length) problems.push('Add at least one port forward.');
  fw.forEach((f, i) => {
    if (!isPort(Number(f.localPort)) || !isPort(Number(f.remotePort))) problems.push(`Forward ${i + 1}: ports must be 1 to 65535.`);
  });
  return problems;
}

// display: the command as a person would type it, without -v, the run
// marker and the -F that points ssh at the config file this app reads.
function buildArgs(profile, runId, display = false) {
  const c = profile.conn;
  const args = display ? [...BASE_OPTS] : ['-v', ...BASE_OPTS, '-o', `SetEnv=${MARKER}=${runId}`];
  // ssh.exe finds its home folder on its own, which can differ from the one
  // this app read the alias from, so name the config file outright.
  if (!display && c.mode === 'alias') args.push('-F', CONFIG_PATH);
  if (c.keyPath) args.push('-i', c.keyPath, '-o', 'IdentitiesOnly=yes');
  if (c.mode !== 'alias') {
    if (c.port) args.push('-p', String(c.port));
    if (c.acceptNew) args.push('-o', 'StrictHostKeyChecking=accept-new');
  }
  for (const f of profile.forwards) {
    const target = (f.target || '127.0.0.1').trim();
    if (f.type === 'R') args.push('-R', `${Number(f.remotePort)}:${target}:${Number(f.localPort)}`);
    else args.push('-L', `${Number(f.localPort)}:${target}:${Number(f.remotePort)}`);
  }
  args.push(c.mode === 'alias' ? c.alias : c.user ? `${c.user}@${c.host}` : c.host);
  return args;
}

function quote(a) {
  return /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

function commandLine(profile) {
  return ['ssh', ...buildArgs(profile, '', true)].map(quote).join(' ');
}

function isNoise(line) {
  if (!line.startsWith('debug')) return false;
  return !/Connecting to|Connection established|Authenticated to|forwarding listening|forwarded to|remote forward success|all expected forwarding|Entering interactive session|Remote: (Forwarding|Server has disabled)|client_input_global_request|Killed by signal/i.test(line);
}

class TunnelManager extends EventEmitter {
  constructor({ sshPath = SSH_EXE } = {}) {
    super();
    this.sshPath = sshPath;
    this.runId = crypto.randomBytes(6).toString('hex');
    this.items = new Map(); // id -> { profile, state, child, timer }
  }

  state(id) {
    const it = this.items.get(id);
    return it ? it.state : { id, status: 'stopped', error: '', detail: '', since: null, pid: null, attempt: 0, nextRetryAt: null, log: [] };
  }

  allStates() {
    return [...this.items.values()].map((it) => it.state);
  }

  pids() {
    return [...this.items.values()].filter((it) => it.child && it.child.exitCode === null).map((it) => it.child.pid);
  }

  _item(profile) {
    let it = this.items.get(profile.id);
    if (!it) {
      it = { profile, child: null, timer: null, stopping: false, state: this.state(profile.id) };
      this.items.set(profile.id, it);
    }
    it.profile = profile;
    return it;
  }

  _set(it, patch) {
    Object.assign(it.state, patch);
    this.emit('state', { ...it.state, log: undefined });
  }

  _log(it, line, kind) {
    const entry = { t: Date.now(), line, kind };
    it.state.log.push(entry);
    if (it.state.log.length > LOG_LIMIT) it.state.log.splice(0, it.state.log.length - LOG_LIMIT);
    this.emit('log', { id: it.profile.id, entry });
  }

  async start(profile, { aliases } = {}) {
    const it = this._item(profile);
    if ((it.child && it.child.exitCode === null) || it.starting) return it.state;
    clearTimeout(it.timer);
    const fail = (msg, detail) => {
      this._set(it, { status: 'failed', error: msg, detail: detail || msg, since: Date.now(), attempt: 0, nextRetryAt: null, pid: null });
      return it.state;
    };
    const problems = validate(profile, aliases);
    if (problems.length) return fail(problems[0], problems.join(' '));
    // OpenSSH for Windows can bind a local port that is already taken, so
    // check local ports ourselves before starting.
    it.starting = true;
    try {
      for (const f of profile.forwards.filter((x) => x.type !== 'R')) {
        const port = Number(f.localPort);
        const owner = [...this.items.values()].find((o) => o !== it && o.child && o.child.exitCode === null && o.profile.forwards.some((g) => g.type !== 'R' && Number(g.localPort) === port));
        if (owner) return fail(`Local port ${port} is already used by "${owner.profile.name}".`);
        if (!(await portFree(port))) return fail(`Local port ${port} is already in use by another program.`);
      }
    } finally {
      it.starting = false;
    }
    it.stopping = false;
    it.hadUp = false;
    it.state.attempt = 0;
    this._spawn(it);
    return it.state;
  }

  _spawn(it) {
    const profile = it.profile;
    const args = buildArgs(profile, this.runId);
    const remoteCount = profile.forwards.filter((f) => f.type === 'R').length;
    const run = { authed: false, session: false, remoteOk: remoteCount === 0, lastError: '', startedAt: Date.now(), wasUp: false };
    it.run = run;
    this._set(it, { status: it.state.attempt > 0 ? 'retrying' : 'connecting', error: it.state.attempt > 0 ? it.state.error : '', nextRetryAt: null, since: Date.now() });
    this._log(it, `$ ${commandLine(profile)}`, 'cmd');

    let child;
    try {
      child = spawn(this.sshPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      this._set(it, { status: 'failed', error: `Could not start ssh.exe: ${e.message}`, detail: e.message, pid: null });
      return;
    }
    it.child = child;
    this._set(it, { pid: child.pid || null });
    this.emit('pids', this.pids());

    let partial = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop();
      for (const l of lines) this._line(it, run, l.trim());
    });
    child.on('error', (e) => {
      run.lastError = e.message;
    });
    child.on('exit', (code) => {
      if (partial) this._line(it, run, partial.trim());
      if (it.child === child) it.child = null;
      this.emit('pids', this.pids());
      this._exited(it, run, code);
    });
  }

  _line(it, run, line) {
    if (!line) return;
    if (!isNoise(line)) this._log(it, line.replace(/^debug1: /, ''), line.startsWith('debug') ? 'debug' : 'msg');
    if (/^Authenticated to/.test(line)) run.authed = true;
    else if (/Entering interactive session/.test(line)) run.session = true;
    else if (/all expected forwarding replies received/.test(line)) run.remoteOk = true;
    else if (!line.startsWith('debug') && !/^(OpenSSH_|Transferred:|Warning: Permanently added|Authenticated to)/.test(line)) {
      run.lastError = line;
    }
    if (!run.wasUp && run.authed && run.session && run.remoteOk && it.run === run) {
      run.wasUp = true;
      it.hadUp = true;
      this._set(it, { status: 'up', error: '', detail: '', since: Date.now(), attempt: 0 });
    }
  }

  _exited(it, run, code) {
    if (it.run !== run) return;
    const raw = run.lastError || (code === 255 ? 'ssh could not connect.' : `ssh exited with code ${code}.`);
    if (it.stopping) {
      this._log(it, 'Stopped.', 'info');
      this._set(it, { status: 'stopped', error: '', detail: '', pid: null, since: Date.now(), nextRetryAt: null, attempt: 0 });
      return;
    }
    const error = run.wasUp ? `Connection dropped. ${friendly(raw) === 'Connection dropped.' ? '' : friendly(raw)}`.trim() : friendly(raw);
    // After a drop the server may still hold the old -R port for a while,
    // so that error is only final on a first connect.
    const permanent = PERMANENT.some((rx) => rx.test(raw)) && !(it.hadUp && /remote port forwarding failed/i.test(raw));
    if (permanent || it.profile.autoReconnect === false) {
      this._log(it, `Failed: ${raw}`, 'error');
      this._set(it, { status: 'failed', error, detail: raw, pid: null, since: Date.now(), nextRetryAt: null });
      return;
    }
    // A connection that stayed up for a while starts the backoff over.
    if (run.wasUp && Date.now() - run.startedAt > 60000) it.state.attempt = 0;
    const delay = BACKOFF[Math.min(it.state.attempt, BACKOFF.length - 1)];
    it.state.attempt += 1;
    this._log(it, `${raw} Reconnecting in ${delay}s (attempt ${it.state.attempt}).`, 'error');
    this._set(it, { status: 'retrying', error, detail: raw, pid: null, nextRetryAt: Date.now() + delay * 1000, since: Date.now() });
    it.timer = setTimeout(() => {
      if (!it.stopping) this._spawn(it);
    }, delay * 1000);
  }

  // Retry waiting tunnels now (after the PC wakes up, for example).
  retryWaiting() {
    for (const it of this.items.values()) {
      if (it.state.status === 'retrying' && !it.child && !it.stopping) {
        clearTimeout(it.timer);
        this._spawn(it);
      }
    }
  }

  stop(id) {
    const it = this.items.get(id);
    if (!it) return this.state(id);
    it.stopping = true;
    clearTimeout(it.timer);
    if (it.child && it.child.exitCode === null) {
      this._set(it, { status: 'stopping' });
      killPid(it.child.pid);
    } else {
      this._set(it, { status: 'stopped', error: '', detail: '', pid: null, nextRetryAt: null, attempt: 0 });
    }
    return it.state;
  }

  forget(id) {
    this.stop(id);
    this.items.delete(id);
  }

  // Synchronous on purpose: used while the app quits.
  stopAll() {
    for (const it of this.items.values()) {
      it.stopping = true;
      clearTimeout(it.timer);
      if (it.child && it.child.exitCode === null) killPid(it.child.pid);
    }
  }

  runningCount() {
    return this.pids().length;
  }
}

function portFree(port) {
  const tryHost = (host) => new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (e) => resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT'));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
  return tryHost('127.0.0.1').then((ok) => (ok ? tryHost('::1') : false));
}

function killPid(pid) {
  if (!pid) return;
  // taskkill is synchronous and also catches any child of ssh.exe.
  const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  if (r.status !== 0) {
    try {
      process.kill(pid);
    } catch {
      /* already gone */
    }
  }
}

// Finds ssh.exe processes that carry our marker: tunnels left behind by an
// earlier run that was killed before it could clean up. Only processes this
// app started have the marker, so the user's own ssh sessions are untouched.
function findOrphans(currentRunId = '') {
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -like '*${MARKER}=*' -and $_.CommandLine -notlike '*${MARKER}=${currentRunId || 'none'}*' } | ForEach-Object { "$($_.ProcessId)" }`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(stdout.split(/\r?\n/).map((s) => parseInt(s, 10)).filter(Boolean));
    });
  });
}

// The ssh.exe processes of one run, by its marker.
function findRun(runId) {
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -like '*${MARKER}=${runId}*' } | ForEach-Object { "$($_.ProcessId)" }`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      resolve(err ? [] : stdout.split(/\r?\n/).map((x) => parseInt(x, 10)).filter(Boolean));
    });
  });
}

async function killOrphans(currentRunId) {
  const pids = await findOrphans(currentRunId);
  pids.forEach(killPid);
  return pids;
}

module.exports = { TunnelManager, buildArgs, commandLine, validate, findOrphans, findRun, killOrphans, SSH_EXE, MARKER };
