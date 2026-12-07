'use strict';
// Drives the real app with Playwright against a server alias in ~/.ssh/config
// (TM_ALIAS, or the first alias).
// Uses a throwaway APPDATA so your own profiles are not touched.
// Tunnels forward to the server's own sshd on 127.0.0.1, so nothing on the
// server changes. Screenshots go to test/screens/.
const { _electron: electron } = require('playwright-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { readAliases } = require('../src/sshconfig');
const { findRun } = require('../src/tunnels');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(__dirname, 'screens');
const P1 = 23934;
const P2 = 23935;
const P3 = 23936;
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-e2e-'));
fs.mkdirSync(SHOTS, { recursive: true });

const ok = (cond, msg) => { if (!cond) throw new Error('FAILED: ' + msg); console.log('  ok  ' + msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function banner(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(5000, () => { s.destroy(); resolve(null); });
    s.on('data', (d) => { s.destroy(); resolve(d.toString().trim()); });
    s.on('error', () => resolve(null));
  });
}

async function launch() {
  // TM_EXE points the test at a packaged build, for example dist\win-unpacked\Tunnel Manager.exe.
  const target = process.env.TM_EXE ? { executablePath: process.env.TM_EXE, args: [] } : { args: [ROOT] };
  const app = await electron.launch({ ...target, cwd: ROOT, env: { ...process.env, APPDATA: appData, TM_TEST: '1', TM_USER_DATA: path.join(appData, 'electron') } });
  const win = await app.firstWindow();
  await win.setViewportSize({ width: 1180, height: 722 }).catch(() => {});
  await win.waitForSelector('.board-head');
  return { app, win };
}

const card = (win, name) => win.locator('.card', { has: win.locator('.name', { hasText: name }) });

async function addTunnel(win, { name, local, remote, manual }) {
  await win.click('#newTunnel');
  await win.fill('input[name=name]', name);
  if (manual) {
    await win.click('.seg button:has-text("Custom host")');
    await win.fill('input[name=host]', manual.host);
    await win.fill('input[name=port]', String(manual.port));
    await win.fill('input[name=user]', manual.user);
    await win.click('.keypick button:has-text("Choose")');
    await win.waitForSelector('.keypick .path:not(.empty-path)');
  }
  await win.fill('input[aria-label="Local port"]', String(local));
  await win.fill('input[aria-label="Remote port"]', String(remote));
  await win.click('button[type=submit]');
  await card(win, name).waitFor();
}

(async () => {
  const hosts = readAliases().hosts;
  const server = hosts.find((a) => a.alias === process.env.TM_ALIAS) || (!process.env.TM_ALIAS && hosts[0]);
  ok(server, `alias ${server ? server.alias : process.env.TM_ALIAS} found in ~/.ssh/config`);

  console.log('launch 1 (empty profiles)');
  let { app, win } = await launch();
  await win.waitForSelector('#empty:not([hidden])');
  await win.screenshot({ path: path.join(SHOTS, '1-empty.png') });

  // The native file dialog cannot be clicked by Playwright, so answer it with
  // the key path the alias already uses. Only the path travels; nothing reads the key.
  await app.evaluate(({ dialog }, keyPath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [keyPath] });
  }, server.identityFile);

  await addTunnel(win, { name: 'VPS sshd', local: P1, remote: Number(server.port || 22) });
  await addTunnel(win, { name: 'Second tunnel', local: P2, remote: Number(server.port || 22) });
  await addTunnel(win, { name: 'Custom host + key', local: P3, remote: Number(server.port || 22), manual: { host: server.hostName, port: server.port || 22, user: server.user } });
  ok((await win.locator('.card').count()) === 3, 'three tunnels saved');

  for (const n of ['VPS sshd', 'Second tunnel', 'Custom host + key']) await card(win, n).locator('.toggle').click();
  for (const n of ['VPS sshd', 'Second tunnel', 'Custom host + key']) await card(win, n).and(win.locator('[data-status=up]')).waitFor({ timeout: 30000 });
  ok(true, 'all three tunnels report up');
  const trayUp = await app.evaluate(() => global.__tmTray());
  ok(trayUp.icon === 'up' && /3 of 3 up/.test(trayUp.tip), `tray icon is green, tooltip "${trayUp.tip}"`);
  ok(/^SSH-2.0/.test(await banner(P1) || ''), `port ${P1} reaches the server`);
  ok(/^SSH-2.0/.test(await banner(P2) || ''), `port ${P2} reaches the server`);
  ok(/^SSH-2.0/.test(await banner(P3) || ''), `port ${P3} reaches the server (custom host + picked key)`);
  await card(win, 'VPS sshd').click();
  await sleep(1500);
  await win.screenshot({ path: path.join(SHOTS, '2-all-up.png') });

  await card(win, 'VPS sshd').locator('.toggle').click();
  await card(win, 'VPS sshd').and(win.locator('[data-status=stopped]')).waitFor({ timeout: 10000 });
  ok((await banner(P1)) === null, `stopping "VPS sshd" closed port ${P1}`);
  ok(/^SSH-2.0/.test(await banner(P2) || ''), `"Second tunnel" still serves port ${P2}`);
  ok((await card(win, 'Second tunnel').getAttribute('data-status')) === 'up', '"Second tunnel" still up');

  // A tunnel that wants a port another tunnel holds fails with a clear error.
  await addTunnel(win, { name: 'Clash', local: P2, remote: 1 });
  await card(win, 'Clash').locator('.toggle').click();
  await card(win, 'Clash').and(win.locator('[data-status=failed]')).waitFor({ timeout: 10000 });
  ok(/already used by "Second tunnel"/.test(await card(win, 'Clash').locator('.meta').innerText()), 'port clash is reported');
  const trayBad = await app.evaluate(() => global.__tmTray());
  ok(trayBad.icon === 'failed' && /1 failed/.test(trayBad.tip), `tray icon turns red, tooltip "${trayBad.tip}"`);
  await card(win, 'Second tunnel').click();
  await sleep(800);
  await win.screenshot({ path: path.join(SHOTS, '3-one-stopped.png') });

  // Simulate a dropped connection: kill that tunnel's ssh.exe from outside.
  const pid = (await card(win, 'Second tunnel').locator('.meta').innerText()).match(/pid (\d+)/)[1];
  require('child_process').spawnSync('taskkill', ['/PID', pid, '/F'], { windowsHide: true });
  await card(win, 'Second tunnel').and(win.locator('[data-status=retrying]')).waitFor({ timeout: 10000 });
  await win.screenshot({ path: path.join(SHOTS, '3b-reconnecting.png') });
  await card(win, 'Second tunnel').and(win.locator('[data-status=up]')).waitFor({ timeout: 30000 });
  ok(/^SSH-2.0/.test(await banner(P2) || ''), `"Second tunnel" reconnected on its own after its ssh.exe (pid ${pid}) was killed`);

  // Editor screenshot.
  await card(win, 'Custom host + key').click();
  await win.click('.panel button:has-text("Edit")');
  await win.screenshot({ path: path.join(SHOTS, '4-editor.png') });
  await win.click('.panel button:has-text("Cancel")');

  const saved = JSON.parse(fs.readFileSync(path.join(appData, 'TunnelManager', 'profiles.json'), 'utf8'));
  ok(saved.tunnels.length === 4, 'profiles.json holds 4 tunnels');
  ok(saved.tunnels.find((t) => t.name === 'Custom host + key').conn.keyPath === server.identityFile, 'key stored as a path only');
  ok(!/PRIVATE KEY/.test(JSON.stringify(saved)), 'no key material in profiles.json');

  // Close the window the way a user would; every ssh.exe must go with it.
  const runId = (await app.evaluate(() => global.__tmTray())).runId;
  const before = await findRun(runId);
  ok(before.length === 2, `2 ssh.exe running before close (found ${before.length})`);
  const exited = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await exited;
  await sleep(800);
  ok((await findRun(runId)).length === 0, 'closing the app left no ssh.exe behind');
  ok((await banner(P2)) === null && (await banner(P3)) === null, 'ports closed after quit');

  console.log('launch 2 (reload profiles)');
  ({ app, win } = await launch());
  await win.waitForSelector('.card');
  ok((await win.locator('.card').count()) === 4, 'profiles reloaded on launch');
  ok((await win.locator('.card[data-status=stopped]').count()) === 4, 'nothing auto-started');
  await win.screenshot({ path: path.join(SHOTS, '5-reloaded.png') });

  // Keep running in tray: closing the window keeps tunnels up, quitting stops them.
  await win.check('#closeToTray');
  await card(win, 'Second tunnel').locator('.toggle').click();
  await card(win, 'Second tunnel').and(win.locator('[data-status=up]')).waitFor({ timeout: 30000 });
  const runId2 = (await app.evaluate(() => global.__tmTray())).runId;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(1500);
  ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 1 && !BrowserWindow.getAllWindows()[0].isVisible()), 'with tray on, closing hides the window');
  ok(/^SSH-2.0/.test(await banner(P2) || ''), 'tunnel keeps running while the app sits in the tray');
  const exited2 = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ app: a }) => a.quit());
  await exited2;
  await sleep(800);
  ok((await findRun(runId2)).length === 0 && (await banner(P2)) === null, 'quitting from the tray stops the tunnel');
  const saved2 = JSON.parse(fs.readFileSync(path.join(appData, 'TunnelManager', 'profiles.json'), 'utf8'));
  ok(saved2.settings.closeToTray === true, 'tray setting saved');

  fs.rmSync(appData, { recursive: true, force: true });
  console.log('E2E PASSED');
})().catch(async (e) => {
  console.error(e.message);
  console.error('Check for leftover test tunnels with: npm run test:backend, or Task Manager (ssh.exe).');
  process.exit(1);
});
