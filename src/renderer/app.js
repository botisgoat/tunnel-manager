'use strict';
/* global tm */

const S = {
  tunnels: [],
  states: {},
  aliases: [],
  servers: [],
  selected: null,
  mode: 'idle', // idle | detail | edit | server
  draft: null,
  errors: [],
  server: null, // the server form: { draft, errors, addToConfig, back }
  confirmDelete: false,
};

const $ = (sel) => document.querySelector(sel);
const list = $('#list');
const panel = $('#panel');

// Small DOM helper. Text always goes in as textContent, never as HTML.
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

const stateOf = (id) => S.states[id] || { status: 'stopped' };
const tunnelOf = (id) => S.tunnels.find((t) => t.id === id);
const running = (st) => ['up', 'connecting', 'retrying', 'stopping'].includes(st.status);
const STATUS_LABEL = { up: 'up', connecting: 'connecting', retrying: 'reconnecting', failed: 'failed', stopped: 'stopped', stopping: 'stopping' };

const serverOf = (id) => S.servers.find((x) => x.id === id);

function hostLabel(t) {
  const c = t.conn;
  if (c.mode === 'alias') return c.alias || 'no server';
  if (c.mode === 'server') return (serverOf(c.serverId) || {}).name || 'no server';
  return c.user ? `${c.user}@${c.host}` : c.host || 'no server';
}

// "user@host:port" for an alias or a saved server, for hints and details.
function address(user, host, port) {
  return `${user ? user + '@' : ''}${host}${port && Number(port) !== 22 ? ':' + port : ''}`;
}

function errorText(e) {
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const hr = Math.floor(m / 60);
  if (hr < 24) return `${hr}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

function toast(text) {
  let el = $('.toast');
  if (!el) document.body.append((el = h('div', { class: 'toast', role: 'status' })));
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------------- cards ---------------- */

function pipeRow(t, f) {
  const host = hostLabel(t);
  const target = f.target && f.target !== '127.0.0.1' && f.target !== 'localhost' ? f.target : '';
  const R = f.type === 'R';
  const left = h('div', { class: `end local${R ? '' : ' listen'}` },
    h('small', {}, R ? (target ? `this pc · ${target}` : 'this pc') : 'this pc'),
    h('b', {}, String(f.localPort)));
  const right = h('div', { class: `end remote${R ? ' listen' : ''}` },
    h('small', {}, R ? `${host} listens` : target ? `${host} · ${target}` : host),
    h('b', {}, String(f.remotePort)));
  const line = h('div', { class: 'line', title: R ? `Server port ${f.remotePort} reaches this PC's port ${f.localPort}` : `This PC's port ${f.localPort} reaches the server's port ${f.remotePort}` },
    h('span', { class: 'flow' }), h('span', { class: 'head' }), h('span', { class: 'break' }, '×'));
  return h('div', { class: 'pipe', 'data-dir': f.type }, left, line, right);
}

function metaFor(t, st) {
  const now = Date.now();
  switch (st.status) {
    case 'up':
      return [`Up for ${duration(now - st.since)}`, h('span', { class: 'mono' }, `  pid ${st.pid}`)];
    case 'connecting':
      return [`Connecting to ${hostLabel(t)}…`];
    case 'stopping':
      return ['Stopping…'];
    case 'retrying': {
      const wait = st.nextRetryAt ? Math.max(0, Math.ceil((st.nextRetryAt - now) / 1000)) : 0;
      return [h('span', { class: 'err' }, st.error || 'Connection lost.'), ` Reconnecting${wait ? ` in ${wait}s` : '…'} (attempt ${st.attempt || 1}).`];
    }
    case 'failed':
      return [h('span', { class: 'err' }, st.error || 'Failed.')];
    default:
      return [t.startOnLaunch ? 'Stopped. Starts when the app opens.' : 'Stopped.'];
  }
}

function buildCard(t) {
  const li = document.getElementById('cardTpl').content.firstElementChild.cloneNode(true);
  li.dataset.id = t.id;
  li.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    select(t.id);
  });
  li.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === li) select(t.id);
  });
  li.querySelector('.toggle').addEventListener('click', () => toggle(t.id));
  return li;
}

function updateCard(li, t) {
  const st = stateOf(t.id);
  li.dataset.status = st.status;
  li.classList.toggle('selected', S.selected === t.id);
  li.setAttribute('aria-label', `${t.name}, ${STATUS_LABEL[st.status]}`);
  li.querySelector('.name').textContent = t.name;
  li.querySelector('.status').textContent = STATUS_LABEL[st.status] || st.status;
  const btn = li.querySelector('.toggle');
  btn.textContent = running(st) ? 'Stop' : 'Start';
  btn.disabled = st.status === 'stopping';
  const sig = JSON.stringify([t.conn, t.forwards]);
  if (li.dataset.sig !== sig) {
    li.dataset.sig = sig;
    li.querySelector('.pipes').replaceChildren(...t.forwards.map((f) => pipeRow(t, f)));
  }
  li.querySelector('.meta').replaceChildren(...metaFor(t, st));
}

function renderList() {
  const existing = new Map([...list.children].map((li) => [li.dataset.id, li]));
  const ordered = S.tunnels.map((t) => {
    const li = existing.get(t.id) || buildCard(t);
    existing.delete(t.id);
    updateCard(li, t);
    return li;
  });
  existing.forEach((li) => li.remove());
  ordered.forEach((li, i) => {
    if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
  });
  $('#empty').hidden = S.tunnels.length > 0;
  list.hidden = S.tunnels.length === 0;
  renderSummary();
}

function renderSummary() {
  const states = S.tunnels.map((t) => stateOf(t.id).status);
  const up = states.filter((s) => s === 'up').length;
  const trouble = states.filter((s) => s === 'failed' || s === 'retrying').length;
  const el = $('#summary');
  el.replaceChildren();
  document.querySelector('.head-actions').querySelectorAll('.ghost').forEach((b) => { b.hidden = !S.tunnels.length; });
  if (!S.tunnels.length) return;
  el.append(h('b', {}, `${up} up`), ` / ${S.tunnels.length}`, trouble ? `  ·  ${trouble} need attention` : '');
  $('#startAll').disabled = !S.tunnels.some((t) => !running(stateOf(t.id)));
  $('#stopAll').disabled = !S.tunnels.some((t) => running(stateOf(t.id)));
}

function renderEmptyActions() {
  const box = $('#emptyActions');
  const targets = [...S.aliases.map((a) => ({ label: a.alias, value: `alias:${a.alias}` })), ...S.servers.map((x) => ({ label: x.name, value: `server:${x.id}` }))];
  $('#emptyText').textContent = targets.length
    ? 'A tunnel makes a port on your server reachable on this PC, or the other way round.'
    : 'Start by adding your server: its address, your user name and your SSH key file. Then add a tunnel to it.';
  box.replaceChildren(
    ...targets.slice(0, 3).map((x) => h('button', { class: 'btn primary', onclick: () => openEditor(null, x.value) }, `New tunnel to ${x.label}`)),
    h('button', { class: `btn${targets.length ? '' : ' primary'}`, onclick: () => openServerForm(null, 'new-tunnel') }, 'Add a server'),
  );
}

/* ---------------- actions ---------------- */

async function toggle(id) {
  const st = stateOf(id);
  if (running(st)) await tm.stop(id);
  else await tm.start(id);
}

function select(id) {
  S.selected = id;
  S.mode = 'detail';
  S.confirmDelete = false;
  renderList();
  renderPanel();
}

function waitFor(id, statuses, ms = 8000) {
  return new Promise((resolve) => {
    if (statuses.includes(stateOf(id).status)) return resolve();
    const off = tm.onState((s) => {
      if (s.id === id && statuses.includes(s.status)) { off(); clearTimeout(timer); resolve(); }
    });
    const timer = setTimeout(() => { off(); resolve(); }, ms);
  });
}

/* ---------------- side panel ---------------- */

function renderPanel() {
  if (S.mode === 'edit') return renderEditor();
  if (S.mode === 'server') return renderServerForm();
  const t = S.selected && tunnelOf(S.selected);
  if (S.mode === 'detail' && t) return renderDetail(t);
  panel.replaceChildren(
    h('div', {}, h('p', { class: 'eyebrow' }, 'How it works'), h('h2', {}, 'Pick a tunnel to see its log')),
    h('p', {}, 'Each tunnel runs its own ssh.exe, so you can start and stop them one by one. If a connection drops, it reconnects on its own.'),
    h('p', {}, 'Closing this window stops every tunnel it started, unless "Keep running in tray" is on. The tray icon turns green when tunnels are up, yellow while connecting and red when one fails.'),
  );
}

function renderDetail(t) {
  const st = stateOf(t.id);
  const c = t.conn;
  const alias = c.mode === 'alias' ? S.aliases.find((a) => a.alias === c.alias) : null;
  const server = c.mode === 'server' ? serverOf(c.serverId) : null;
  const keyText = (server && server.keyPath) || c.keyPath || (alias && alias.identityFile ? `${alias.identityFile} (from ssh config)` : 'ssh default keys');
  const hostText = alias
    ? `${alias.alias}  →  ${address(alias.user, alias.hostName || alias.alias, alias.port)}`
    : server
      ? `${server.name}  →  ${address(server.user, server.host, server.port)}`
      : `${hostLabel(t)} (missing)`;
  const logList = h('ul', { class: 'log', id: 'log', 'aria-label': 'Connection log' });
  panel.replaceChildren(
    h('div', {},
      h('p', { class: 'eyebrow' }, `Tunnel · ${STATUS_LABEL[st.status]}`),
      h('h2', {}, t.name)),
    h('div', { class: 'row' },
      h('button', { class: `btn small ${running(st) ? '' : 'primary'}`, disabled: st.status === 'stopping', onclick: () => toggle(t.id) }, running(st) ? 'Stop' : 'Start'),
      h('button', { class: 'btn small', onclick: () => openEditor(t) }, 'Edit'),
      h('button', { class: 'btn small', onclick: () => duplicate(t) }, 'Duplicate'),
      h('button', { class: 'btn small', onclick: async () => { await tm.copyCommand(t); toast('ssh command copied'); } }, 'Copy command')),
    h('dl', { class: 'kv' },
      h('dt', {}, 'Server'), h('dd', {}, hostText),
      h('dt', {}, 'Key file'), h('dd', {}, keyText),
      h('dt', {}, 'Forwards'), h('dd', {}, t.forwards.map((f) => (f.type === 'R' ? `server :${f.remotePort} → pc ${f.target}:${f.localPort}` : `pc :${f.localPort} → server ${f.target}:${f.remotePort}`)).join('\n')),
      h('dt', {}, 'Reconnect'), h('dd', {}, t.autoReconnect ? 'automatic' : 'off'),
      h('dt', {}, 'On launch'), h('dd', {}, t.startOnLaunch ? 'starts with the app' : 'manual')),
    h('div', {}, h('p', { class: 'eyebrow' }, 'Log'), logList),
    h('div', { class: 'row' },
      S.confirmDelete
        ? [h('button', { class: 'btn danger', onclick: () => remove(t.id) }, 'Delete for good'), h('button', { class: 'btn ghost', onclick: () => { S.confirmDelete = false; renderPanel(); } }, 'Keep it')]
        : h('button', { class: 'btn danger small', onclick: () => { S.confirmDelete = true; renderPanel(); } }, 'Delete tunnel')),
  );
  tm.log(t.id).then((entries) => {
    if (S.selected !== t.id || S.mode !== 'detail') return;
    logList.replaceChildren(...(entries.length ? entries.map(logItem) : [h('li', { class: 'none' }, 'Nothing yet. Start the tunnel to see ssh output here.')]));
    logList.scrollTop = logList.scrollHeight;
  });
}

function logItem(e) {
  const time = new Date(e.t).toLocaleTimeString([], { hour12: false });
  return h('li', { class: e.kind === 'cmd' ? 'cmd-line' : e.kind }, h('time', {}, time), e.line);
}

async function remove(id) {
  await tm.remove(id);
  S.tunnels = S.tunnels.filter((t) => t.id !== id);
  delete S.states[id];
  S.selected = null;
  S.mode = 'idle';
  renderList();
  renderPanel();
  renderEmptyActions();
  toast('Tunnel deleted');
}

/* ---------------- editor ---------------- */

// target is "alias:<name>" or "server:<id>"; without one, the first server.
function connFor(target) {
  const first = S.aliases[0] ? `alias:${S.aliases[0].alias}` : S.servers[0] ? `server:${S.servers[0].id}` : '';
  const [kind, value] = (target || first).split(/:(.*)/);
  return kind === 'server' ? { mode: 'server', serverId: value, alias: '', keyPath: '' } : { mode: 'alias', alias: value || '', serverId: '', keyPath: '' };
}

function blankTunnel(target) {
  return {
    id: null,
    name: '',
    conn: connFor(target),
    forwards: [{ type: 'L', localPort: '', remotePort: '', target: '127.0.0.1' }],
    autoReconnect: true,
    startOnLaunch: false,
  };
}

function openEditor(t, target) {
  S.draft = t ? JSON.parse(JSON.stringify(t)) : blankTunnel(target);
  S.errors = [];
  S.mode = 'edit';
  renderPanel();
  const first = panel.querySelector('input[name=name]');
  if (first) first.focus();
}

function duplicate(t) {
  const copy = JSON.parse(JSON.stringify(t));
  copy.id = null;
  copy.name = `${t.name} copy`;
  S.draft = copy;
  S.errors = [];
  S.mode = 'edit';
  renderPanel();
}

function suggestName(d) {
  const host = hostLabel(d);
  const ports = d.forwards.filter((f) => f.localPort || f.remotePort).map((f) => f.remotePort || f.localPort).join(', ');
  return ports ? `${host} ${ports}` : host;
}

function validateDraft(d) {
  const errs = [];
  const port = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 65535;
  if ((d.conn.mode === 'alias' && !d.conn.alias) || (d.conn.mode === 'server' && !serverOf(d.conn.serverId))) errs.push('Choose a server, or add one.');
  if (!d.forwards.length) errs.push('Add at least one port forward.');
  d.forwards.forEach((f, i) => {
    if (!port(f.localPort) || !port(f.remotePort)) errs.push(`Forward ${i + 1}: both ports must be numbers from 1 to 65535.`);
  });
  const locals = d.forwards.filter((f) => f.type === 'L').map((f) => Number(f.localPort));
  if (new Set(locals).size !== locals.length) errs.push('Two forwards use the same local port.');
  return errs;
}

async function saveDraft() {
  const d = S.draft;
  if (!d.name.trim()) d.name = suggestName(d);
  S.errors = validateDraft(d);
  if (S.errors.length) return renderEditor();
  const wasRunning = d.id && running(stateOf(d.id));
  const saved = await tm.save(d);
  const i = S.tunnels.findIndex((t) => t.id === saved.id);
  if (i >= 0) S.tunnels[i] = saved;
  else S.tunnels.push(saved);
  S.selected = saved.id;
  S.mode = 'detail';
  renderList();
  renderPanel();
  renderEmptyActions();
  if (wasRunning) {
    toast('Saved. Restarting the tunnel with the changes…');
    await tm.stop(saved.id);
    await waitFor(saved.id, ['stopped', 'failed']);
    await tm.start(saved.id);
  } else {
    toast(i >= 0 ? 'Changes saved' : 'Tunnel saved');
  }
}

function renderEditor() {
  const d = S.draft;
  const c = d.conn;
  const isNew = !d.id;
  const set = (fn) => (e) => { fn(e.target.value, e); };
  const alias = S.aliases.find((a) => a.alias === c.alias);

  const server = c.mode === 'server' ? serverOf(c.serverId) : null;
  const current = c.mode === 'server' ? `server:${c.serverId}` : c.alias ? `alias:${c.alias}` : '';
  const hasServers = S.aliases.length + S.servers.length > 0;
  const picker = hasServers
    ? h('label', { class: 'field' }, 'Server',
      h('select', { class: 'mono', name: 'server', onchange: (e) => {
        if (e.target.value === 'new') return openServerForm(null, 'tunnel');
        Object.assign(c, connFor(e.target.value));
        renderEditor();
      } },
      S.aliases.length ? h('optgroup', { label: 'From ~/.ssh/config' }, S.aliases.map((a) => h('option', { value: `alias:${a.alias}`, selected: current === `alias:${a.alias}` }, a.alias))) : null,
      S.servers.length ? h('optgroup', { label: 'Saved in this app' }, S.servers.map((x) => h('option', { value: `server:${x.id}`, selected: current === `server:${x.id}` }, x.name))) : null,
      h('option', { value: 'new' }, '+ Add a server…')))
    : h('div', { class: 'no-server' },
      h('p', { class: 'hint' }, 'No servers yet. Add one with its address, your user name and your key file.'),
      h('button', { type: 'button', class: 'btn small primary', onclick: () => openServerForm(null, 'tunnel') }, 'Add a server'));
  const hostFields = [
    picker,
    alias ? h('p', { class: 'hint' }, `${address(alias.user, alias.hostName || alias.alias, alias.port)}${alias.identityFile ? ' · key from ssh config' : ''}`) : null,
    server ? h('p', { class: 'hint row-hint' }, `${address(server.user, server.host, server.port)}${server.keyPath ? ' · key file set' : ''}`,
      h('button', { type: 'button', class: 'link', onclick: () => openServerForm(server, 'tunnel') }, 'Edit server')) : null,
  ];

  const keyBox = h('div', { class: 'keypick' },
    h('span', { class: `path${c.keyPath ? '' : ' empty-path'}`, title: c.keyPath || '' }, c.keyPath || 'Use the key from ssh config'),
    h('button', { class: 'btn small', type: 'button', onclick: async () => { const p = await tm.pickKey(); if (p) { c.keyPath = p; renderEditor(); } } }, 'Choose…'),
    c.keyPath ? h('button', { class: 'btn small ghost', type: 'button', onclick: () => { c.keyPath = ''; renderEditor(); } }, 'Clear') : null);

  const fwds = d.forwards.map((f, i) => {
    const R = f.type === 'R';
    return h('div', { class: 'fwd' },
      h('label', {}, 'Type', h('button', { type: 'button', class: 'dir', title: R ? 'Remote forward (-R): a server port reaches this PC' : 'Local forward (-L): a PC port reaches the server', onclick: () => { f.type = R ? 'L' : 'R'; renderEditor(); } }, R ? '-R' : '-L')),
      h('label', {}, R ? 'Server port' : 'PC port', h('input', { type: 'number', min: 1, max: 65535, placeholder: R ? '9000' : '8888', value: R ? f.remotePort : f.localPort, 'aria-label': R ? 'Server port' : 'Local port', oninput: set((v) => { if (R) f.remotePort = v; else f.localPort = v; }) })),
      h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'),
      h('label', {}, R ? 'PC port' : 'Server port', h('input', { type: 'number', min: 1, max: 65535, placeholder: R ? '3000' : '8888', value: R ? f.localPort : f.remotePort, 'aria-label': R ? 'Local port' : 'Remote port', oninput: set((v) => { if (R) f.localPort = v; else f.remotePort = v; }) })),
      h('button', { type: 'button', class: 'rm', title: 'Remove this forward', 'aria-label': 'Remove this forward', onclick: () => { d.forwards.splice(i, 1); renderEditor(); } }, '×'),
      h('label', { class: 'target' }, R ? 'Target host on this PC' : 'Target host on the server', h('input', { type: 'text', value: f.target, spellcheck: 'false', oninput: set((v) => { f.target = v; }) })),
      h('p', { class: 'fwd-explain' }, R ? 'The server listens on its port and sends connections to this PC.' : 'This PC listens on its port and sends connections through the server.'));
  });

  panel.replaceChildren(
    h('div', {}, h('p', { class: 'eyebrow' }, isNew ? 'New tunnel' : 'Edit tunnel'), h('h2', {}, d.name || (isNew ? 'Untitled tunnel' : 'Edit'))),
    h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); saveDraft(); } },
      h('label', { class: 'field' }, 'Name', h('input', { type: 'text', name: 'name', value: d.name, placeholder: suggestName(d) || 'Jupyter on the VPS', maxlength: 60, oninput: set((v) => { d.name = v; panel.querySelector('h2').textContent = v || 'Untitled tunnel'; }) })),
      h('fieldset', {},
        h('legend', {}, 'Server'),
        hostFields,
        c.mode === 'alias' && c.alias ? h('div', { class: 'field' }, h('span', { class: 'hint' }, 'Key file (optional, overrides the one in ssh config)'), keyBox) : null),
      h('fieldset', {},
        h('legend', {}, 'Port forwards'),
        fwds,
        h('button', { type: 'button', class: 'btn small', onclick: () => { d.forwards.push({ type: 'L', localPort: '', remotePort: '', target: '127.0.0.1' }); renderEditor(); } }, '+ Add forward')),
      h('fieldset', {},
        h('legend', {}, 'Behaviour'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.autoReconnect, onchange: (e) => { d.autoReconnect = e.target.checked; } }),
          h('span', {}, 'Reconnect when the connection drops', h('small', {}, 'Retries after 2, 4, 8, 15, then every 30 seconds.'))),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.startOnLaunch, onchange: (e) => { d.startOnLaunch = e.target.checked; } }),
          h('span', {}, 'Start when the app opens'))),
      S.errors.length ? h('ul', { class: 'errors', role: 'alert' }, S.errors.map((e) => h('li', {}, e))) : null,
      h('div', { class: 'form-actions' },
        h('button', { type: 'submit', class: 'btn primary' }, isNew ? 'Save tunnel' : 'Save changes'),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => { S.mode = S.selected ? 'detail' : 'idle'; renderPanel(); } }, 'Cancel'))),
  );
}

/* ---------------- boot ---------------- */

async function boot() {
  const snap = await tm.getState();
  S.tunnels = snap.tunnels;
  S.states = snap.states;
  S.aliases = snap.aliases;
  S.servers = snap.servers || [];
  $('#sshInfo').textContent = `${snap.sshFound ? snap.sshPath : 'ssh.exe not found: install the Windows OpenSSH client'}  ·  ${snap.aliases.length} host alias${snap.aliases.length === 1 ? '' : 'es'} in ~/.ssh/config`;
  if (!snap.sshFound) showNotice('OpenSSH client not found at C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe. Add it in Settings > System > Optional features.');
  if (snap.cleaned && snap.cleaned.length) cleanedNotice(snap.cleaned);
  $('#closeToTray').checked = !!(snap.settings && snap.settings.closeToTray);
  renderList();
  renderPanel();
  renderEmptyActions();
}

function showNotice(text) {
  const n = $('#notice');
  n.textContent = text;
  n.hidden = false;
}
function cleanedNotice(pids) {
  showNotice(`Closed ${pids.length} tunnel${pids.length === 1 ? '' : 's'} left running by an earlier session (pid ${pids.join(', ')}).`);
}

tm.onState((s) => {
  S.states[s.id] = { ...(S.states[s.id] || {}), ...s };
  renderList();
  if (S.mode === 'detail' && S.selected === s.id) {
    // Keep the log, refresh the rest.
    const logEl = $('#log');
    const scroll = logEl && logEl.scrollTop;
    renderDetail(tunnelOf(s.id));
    if (logEl && scroll) $('#log').scrollTop = scroll;
  }
});

tm.onLog(({ id, entry }) => {
  if (S.mode !== 'detail' || S.selected !== id) return;
  const logEl = $('#log');
  if (!logEl) return;
  const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 30;
  const none = logEl.querySelector('.none');
  if (none) none.remove();
  logEl.append(logItem(entry));
  while (logEl.children.length > 300) logEl.firstChild.remove();
  if (atBottom) logEl.scrollTop = logEl.scrollHeight;
});

tm.onCleaned(cleanedNotice);

$('#newTunnel').addEventListener('click', () => openEditor());
$('#startAll').addEventListener('click', () => S.tunnels.forEach((t) => { if (!running(stateOf(t.id))) tm.start(t.id); }));
$('#stopAll').addEventListener('click', () => S.tunnels.forEach((t) => { if (running(stateOf(t.id))) tm.stop(t.id); }));
$('#openData').addEventListener('click', () => tm.openData());
$('#closeToTray').addEventListener('change', async (e) => {
  await tm.setSettings({ closeToTray: e.target.checked });
  toast(e.target.checked ? 'Closing the window now keeps tunnels running in the tray' : 'Closing the window now stops every tunnel');
});
tm.onSettings((st) => { $('#closeToTray').checked = st.closeToTray; });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.mode === 'server') { closeServerForm(); return; }
  if (e.key === 'Escape' && S.mode === 'edit') { S.mode = S.selected ? 'detail' : 'idle'; renderPanel(); }
  if (e.key === 'n' && e.ctrlKey) { e.preventDefault(); openEditor(); }
});

// Tick uptime and retry countdowns without rebuilding the pipes.
setInterval(() => {
  for (const li of list.children) {
    const t = tunnelOf(li.dataset.id);
    if (t) li.querySelector('.meta').replaceChildren(...metaFor(t, stateOf(t.id)));
  }
}, 1000);

boot();

/* ---------------- server form ---------------- */

// back: 'tunnel' returns to the tunnel editor, 'new-tunnel' opens a new
// tunnel for the saved server, anything else goes back to the list.
function openServerForm(server, back) {
  S.server = {
    draft: server ? { ...server } : { id: null, name: '', host: '', user: '', port: 22, keyPath: '', acceptNew: true },
    errors: [],
    addToConfig: false,
    back,
    confirmDelete: false,
  };
  S.mode = 'server';
  renderPanel();
  const first = panel.querySelector('input[name=serverName]');
  if (first) first.focus();
}

function closeServerForm(target) {
  const back = S.server.back;
  S.server = null;
  if (back === 'tunnel' && S.draft) {
    if (target) Object.assign(S.draft.conn, connFor(target));
    S.mode = 'edit';
    return renderPanel();
  }
  if (back === 'new-tunnel' && target) return openEditor(null, target);
  S.mode = S.selected ? 'detail' : 'idle';
  renderPanel();
}

function validateServer(d, addToConfig) {
  const errs = [];
  const taken = [...S.aliases.map((a) => a.alias), ...S.servers.filter((x) => x.id !== d.id).map((x) => x.name)].map((n) => n.toLowerCase());
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(d.name)) errs.push('Give the server a short name: letters, numbers, dots, dashes or underscores, no spaces.');
  else if (taken.includes(d.name.toLowerCase())) errs.push(`The name "${d.name}" is already used${addToConfig ? ' in ~/.ssh/config or the app' : ''}.`);
  if (!d.host.trim()) errs.push('Enter the server address, an IP address or a domain name.');
  if (!(Number.isInteger(Number(d.port)) && Number(d.port) >= 1 && Number(d.port) <= 65535)) errs.push('SSH port must be a number from 1 to 65535. The usual port is 22.');
  if (!d.user.trim()) errs.push('Enter the user name you log in with.');
  if (!d.keyPath) errs.push('Choose your private key file.');
  return errs;
}

async function saveServerDraft() {
  const f = S.server;
  const d = f.draft;
  d.name = d.name.trim();
  f.errors = validateServer(d, f.addToConfig);
  if (f.errors.length) return renderServerForm();
  try {
    if (f.addToConfig && !d.id) {
      S.aliases = await tm.addAlias(d);
      toast(`Added Host ${d.name} to ~/.ssh/config`);
      renderEmptyActions();
      return closeServerForm(`alias:${d.name}`);
    }
    const saved = await tm.saveServer(d);
    const i = S.servers.findIndex((x) => x.id === saved.id);
    if (i >= 0) S.servers[i] = saved;
    else S.servers.push(saved);
    toast(i >= 0 ? 'Server saved' : `Added server ${saved.name}`);
    renderList();
    renderEmptyActions();
    closeServerForm(`server:${saved.id}`);
  } catch (e) {
    f.errors = [errorText(e)];
    renderServerForm();
  }
}

async function deleteServer(id) {
  try {
    await tm.removeServer(id);
    S.servers = S.servers.filter((x) => x.id !== id);
    if (S.draft && S.draft.conn.mode === 'server' && S.draft.conn.serverId === id) Object.assign(S.draft.conn, connFor());
    toast('Server deleted');
    renderEmptyActions();
    closeServerForm();
  } catch (e) {
    S.server.errors = [errorText(e)];
    S.server.confirmDelete = false;
    renderServerForm();
  }
}

function renderServerForm() {
  const f = S.server;
  const d = f.draft;
  const isNew = !d.id;
  const set = (fn) => (e) => { fn(e.target.value, e); };
  const keyBox = h('div', { class: 'keypick' },
    h('span', { class: `path${d.keyPath ? '' : ' empty-path'}`, title: d.keyPath || '' }, d.keyPath || 'No key chosen'),
    h('button', { class: 'btn small', type: 'button', onclick: async () => { const p = await tm.pickKey(); if (p) { d.keyPath = p; renderServerForm(); } } }, 'Choose…'));

  panel.replaceChildren(
    h('div', {}, h('p', { class: 'eyebrow' }, isNew ? 'New server' : 'Edit server'), h('h2', {}, d.name || 'Your server')),
    h('p', {}, isNew ? 'Save the details once, then pick this server for any tunnel.' : 'Tunnels that use this server pick up the changes the next time they start.'),
    h('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); saveServerDraft(); } },
      h('fieldset', {},
        h('label', { class: 'field' }, 'Name', h('input', { type: 'text', class: 'mono', name: 'serverName', value: d.name, placeholder: 'myserver', maxlength: 40, spellcheck: 'false', oninput: set((v) => { d.name = v; panel.querySelector('h2').textContent = v || 'Your server'; }) }),
          h('span', { class: 'hint' }, 'A short label for this server, without spaces.')),
        h('div', { class: 'grid2' },
          h('label', { class: 'field' }, 'Server address', h('input', { type: 'text', class: 'mono', name: 'host', value: d.host, placeholder: '203.0.113.10', spellcheck: 'false', oninput: set((v) => { d.host = v; }) })),
          h('label', { class: 'field' }, 'SSH port', h('input', { type: 'number', class: 'mono', name: 'port', value: d.port, min: 1, max: 65535, oninput: set((v) => { d.port = v === '' ? '' : Number(v); }) }))),
        h('label', { class: 'field' }, 'User', h('input', { type: 'text', class: 'mono', name: 'user', value: d.user, placeholder: 'ubuntu', spellcheck: 'false', oninput: set((v) => { d.user = v; }) })),
        h('div', { class: 'field' }, h('span', { class: 'hint' }, 'Private key file'), keyBox),
        h('p', { class: 'hint' }, 'Only the file path is saved. The key itself is never read or copied.'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: d.acceptNew, onchange: (e) => { d.acceptNew = e.target.checked; } }),
          h('span', {}, 'Trust the server key on first connect', h('small', {}, 'Saves a new host key to known_hosts. A changed key is still refused.'))),
        isNew ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'addToConfig', checked: f.addToConfig, onchange: (e) => { f.addToConfig = e.target.checked; } }),
          h('span', {}, 'Also save it in ~/.ssh/config', h('small', {}, 'Adds a Host entry, so "ssh <name>" works in a terminal too. A backup of the file is kept as config.bak-tunnel-manager.'))) : null),
      f.errors.length ? h('ul', { class: 'errors', role: 'alert' }, f.errors.map((e) => h('li', {}, e))) : null,
      h('div', { class: 'form-actions' },
        h('button', { type: 'submit', class: 'btn primary' }, isNew ? 'Save server' : 'Save changes'),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => closeServerForm() }, 'Cancel'),
        isNew ? null : h('span', { class: 'grow' }),
        isNew ? null : f.confirmDelete
          ? h('button', { type: 'button', class: 'btn danger small', onclick: () => deleteServer(d.id) }, 'Delete for good')
          : h('button', { type: 'button', class: 'btn danger small', onclick: () => { f.confirmDelete = true; renderServerForm(); } }, 'Delete server'))),
  );
}
