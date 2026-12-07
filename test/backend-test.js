'use strict';
// Backend test against a real server through a Host alias in ~/.ssh/config
// (TM_ALIAS, or the first alias), no UI.
// Forwards local 23934 to the server's own sshd on 127.0.0.1 and reads
// its banner, so nothing on the server is touched. Then a -R forward is added
// on a free loopback port of the server and removed again.
const net = require('net');
const { TunnelManager, findOrphans, findRun } = require('../src/tunnels');
const { readAliases } = require('../src/sshconfig');

const HOSTS = readAliases().hosts;
const HOST = HOSTS.find((a) => a.alias === process.env.TM_ALIAS) || (!process.env.TM_ALIAS && HOSTS[0]);
if (!HOST) {
  console.error('No usable Host alias in ~/.ssh/config. Set TM_ALIAS.');
  process.exit(1);
}
const ALIAS = HOST.alias;
const LOCAL = 23934;
// The server's own sshd, seen from the server itself.
const REMOTE_SSHD = Number(process.env.TM_REMOTE_PORT || HOST.port || 22);

function banner(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(5000, () => { s.destroy(); resolve(null); });
    s.on('data', (d) => { s.destroy(); resolve(d.toString().trim()); });
    s.on('error', () => resolve(null));
  });
}

function waitFor(mgr, id, statuses, ms = 25000) {
  return new Promise((resolve, reject) => {
    const st = mgr.state(id).status;
    if (statuses.includes(st)) return resolve(st);
    const t = setTimeout(() => { mgr.off('state', on); reject(new Error(`timeout waiting for ${statuses} (now ${mgr.state(id).status}: ${mgr.state(id).error})`)); }, ms);
    function on(s) {
      if (s.id === id && statuses.includes(s.status)) { clearTimeout(t); mgr.off('state', on); resolve(s.status); }
    }
    mgr.on('state', on);
  });
}

let mgr;
(async () => {
  const aliases = readAliases().hosts;
  console.log('aliases:', aliases.map((a) => a.alias).join(', '));
  mgr = new TunnelManager();
  mgr.on('state', (s) => console.log(`  [${s.id}] ${s.status}${s.error ? ' - ' + s.error : ''}`));

  const a = { id: 'sshd', name: 'VPS sshd banner', conn: { mode: 'alias', alias: ALIAS }, forwards: [{ type: 'L', localPort: LOCAL, remotePort: REMOTE_SSHD }], autoReconnect: true };
  const b = { id: 'rev', name: 'Reverse test', conn: { mode: 'alias', alias: ALIAS }, forwards: [{ type: 'L', localPort: LOCAL + 1, remotePort: REMOTE_SSHD }, { type: 'R', localPort: LOCAL, remotePort: 39123 }], autoReconnect: true };
  const bad = { id: 'bad', name: 'Taken port', conn: { mode: 'alias', alias: ALIAS }, forwards: [{ type: 'L', localPort: LOCAL, remotePort: REMOTE_SSHD }] };

  await mgr.start(a, { aliases });
  await mgr.start(b, { aliases });
  await waitFor(mgr, 'sshd', ['up']);
  await waitFor(mgr, 'rev', ['up']);
  console.log('banner via tunnel A:', await banner(LOCAL));
  console.log('banner via tunnel B:', await banner(LOCAL + 1));

  // A second tunnel on a port already in use must fail, not retry forever.
  await mgr.start(bad, { aliases });
  await waitFor(mgr, 'bad', ['failed']);
  console.log('taken port ->', mgr.state('bad').error);

  // Stop A only; B must stay up.
  mgr.stop('sshd');
  await waitFor(mgr, 'sshd', ['stopped']);
  console.log('after stopping A: port A', (await banner(LOCAL)) ? 'OPEN (bad)' : 'closed', '| B', mgr.state('rev').status, (await banner(LOCAL + 1)) ? 'still serving' : 'NOT serving');

  // Simulate a drop: kill B's ssh.exe from outside, expect auto-reconnect.
  const pid = mgr.state('rev').pid;
  require('child_process').spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true });
  await waitFor(mgr, 'rev', ['retrying']);
  console.log('after killing B pid', pid, '->', mgr.state('rev').status, mgr.state('rev').error);
  await waitFor(mgr, 'rev', ['up']);
  console.log('B reconnected, new pid', mgr.state('rev').pid, 'banner:', await banner(LOCAL + 1));

  mgr.stopAll();
  await new Promise((r) => setTimeout(r, 1000));
  let left = await findRun(mgr.runId);
  console.log('ssh.exe of this run left after stopAll:', left.length);
  if (left.length) process.exit(1);

  // Orphan sweep: start a detached marked ssh.exe the way a crashed run
  // would leave it, then check the startup sweep would find it. Only that
  // one process is killed, so tunnels of an installed copy stay untouched.
  const { spawn, spawnSync } = require('child_process');
  const { SSH_EXE, MARKER } = require('../src/tunnels');
  const fake = `crashedrun${Date.now()}`;
  const orphan = spawn(SSH_EXE, ['-N', '-o', 'BatchMode=yes', '-o', `SetEnv=${MARKER}=${fake}`, '-L', `${LOCAL + 2}:127.0.0.1:${REMOTE_SSHD}`, ALIAS], { detached: true, stdio: 'ignore', windowsHide: true });
  orphan.unref();
  await new Promise((r) => setTimeout(r, 4000));
  const found = (await findOrphans(mgr.runId)).includes(orphan.pid);
  console.log('orphan pid', orphan.pid, 'found by the sweep:', found);
  spawnSync('taskkill', ['/PID', String(orphan.pid), '/F'], { windowsHide: true });
  await new Promise((r) => setTimeout(r, 500));
  left = await findRun(fake);
  console.log('orphan left at the end:', left.length);
  process.exit(left.length || !found ? 1 : 0);
})().catch((e) => { console.error('FAIL', e.message); mgr && mgr.stopAll(); setTimeout(() => process.exit(1), 500); });
