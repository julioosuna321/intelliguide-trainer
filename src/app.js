// IntelliGuide Trainer — screen layer for Meta Ray-Ban Display Web Apps.
// All decisions live in trainer-core.js; this file only renders states and forwards input.
import { Trainer, STATES, validateProcedure } from './trainer-core.js';
import { GlassesAgent, MACHINE_STATIONS } from './agent-core.js';
import { topics, DEFAULT_NS } from './mix-topics.js';
import { startMixLink } from './mix-link.js';
import { parseStationCode, startScan } from './scan.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.get('debug') === '1';
const RUNS_KEY = 'ig.runs.v1';
const APP_VERSION = '2.2';
const MIX_ON = params.get('mix') !== '0';            // ?mix=0 runs the trainer without MIX
const MIX_NS = params.get('ns') || DEFAULT_NS;
const MIX_BROKER = params.get('broker') || null;      // e.g. ws://localhost:9001 for tests
const LOAD_TIMEOUT_MS = 8000;
const ID_RE = /^[a-z0-9-]{2,40}$/;

const app = document.getElementById('app');
const trainer = new Trainer();
let catalog = [];          // procedures/index.json
let ui = { confirmAbort: false, loading: false, battery: null, lowBatteryShown: false };
let navDepth = 0;          // history entries we pushed (Neural Band "back" = history back)
const log = [];
let agent = null;          // Machine Agent (Assignment 4), created at boot when MIX is on
let link = null;
const mixLog = [];

// ---------- events, logging, persistence ----------
trainer.on(ev => {
  log.push(ev);
  if (log.length > 300) log.shift();
  window.dispatchEvent(new CustomEvent('intelliguide:event', { detail: ev }));
  if (ev.type === 'JOB_COMPLETE') saveRun(ev);
  if (DEBUG) renderDebug();
});

function readRuns() {
  try { return JSON.parse(localStorage.getItem(RUNS_KEY) || '[]'); } catch (_) { return []; }
}
function saveRun(ev) {
  const m = ev.metrics;
  const runs = readRuns();
  runs.push({
    procedureId: ev.procedureId,
    version: trainer.procedure?.version || '',
    finishedAt: ev.ts,
    totalS: +(m.totalMs / 1000).toFixed(1),
    activeS: +(m.activeMs / 1000).toFixed(1),
    steps: m.stepsConfirmed,
    backs: m.backs, helps: m.helps, pauses: m.pauses,
  });
  try { localStorage.setItem(RUNS_KEY, JSON.stringify(runs.slice(-200))); } catch (_) { /* storage full or blocked: run still completes */ }
}

// ---------- loading ----------
async function fetchJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), LOAD_TIMEOUT_MS);
  try {
    const r = await fetch(url, { cache: 'no-cache', signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function loadCatalog() {
  try { catalog = (await fetchJson('procedures/index.json')).procedures || []; }
  catch (e) { trainer.setFault('CATALOG_LOAD_FAILED', `Could not load the procedure list (${e.message}).`); }
}

async function loadProcedure(id) {
  if (!ID_RE.test(id || '')) return trainer.setFault('UNKNOWN_PROCEDURE', `"${id}" is not a valid procedure id.`);
  ui.loading = true; render();
  try {
    const p = await fetchJson(`procedures/${id}.json`);
    const r = trainer.load(p);
    if (r.ok) push();
    return r;
  } catch (e) {
    return trainer.setFault('LOAD_FAILED', `Could not load "${id}" (${e.name === 'AbortError' ? 'timed out' : e.message}).`);
  } finally { ui.loading = false; render(); }
}

// ---------- navigation (Back gesture = browser history back) ----------
function push() { history.pushState({ ig: ++navDepth }, ''); }

window.addEventListener('popstate', () => {
  navDepth = Math.max(0, navDepth - 1);
  ui.confirmAbort = false;
  const s = trainer.state;
  if (s === STATES.RUNNING || s === STATES.HAZARD_ACK) trainer.back();
  else if (s === STATES.READY || s === STATES.COMPLETE || s === STATES.ABORTED || s === STATES.FAULT) trainer.unload();
  // PAUSED: Back does nothing; the wearer must choose Resume, Help or Stop.
  render();
});

function goBack() { if (navDepth > 0) history.back(); else { trainer.back(); render(); } }

// ---------- commands (shared by buttons and the agent API) ----------
const cmd = {
  start()   { const r = trainer.start(); if (r.ok) push(); render(); return r; },
  confirm() { const was = trainer.state; const r = trainer.confirm(); if (r.ok && was === STATES.RUNNING && trainer.state !== STATES.COMPLETE) push(); render(); return r; },
  back()    { if (trainer.state === STATES.RUNNING || trainer.state === STATES.HAZARD_ACK) { goBack(); return { ok: true }; } return { ok: false, error: 'INVALID_IN_STATE', state: trainer.state }; },
  pause()   { const r = trainer.pause('operator'); render(); return r; },
  resume()  { const r = trainer.resume(); render(); return r; },
  help()    { const r = trainer.requestHelp(); render(); return r; },
  abort()   { ui.confirmAbort = false; const r = trainer.abort(); render(); return r; },
  again()   { const r = trainer.reset(); render(); return r; },
  home()    { navDepth = 0; ui.scanned = null; const r = trainer.unload(); render(); return r; },
  scan()    { return scanStation(); },
  scanCancel() { stopScan(); ui.scan = null; render(); return { ok: true }; },
  decline() { agent?.decline(); render(); return { ok: true }; },
};

// The deterministic program as the agent sees it ("the machine").
const machine = {
  state: () => trainer.state,
  status: () => trainer.status(),
  load: proc => { const r = trainer.load(proc); if (r.ok) push(); render(); return r; },
  unload: () => cmd.home(),
  pause: reason => { const r = trainer.pause(reason); render(); return r; },
};

// ---------- rendering ----------
// The screen has three fixed parts: #content (text, re-drawn), #tiles (training list, drawn once)
// and #actions (4 buttons created ONCE and re-labelled). Because the buttons are never replaced,
// the glasses keep the yellow focus on the button you were on when you move to the next step.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = ms => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

app.innerHTML = '<div id="content"></div><video id="cam" class="cam" muted playsinline hidden></video><div id="tiles" class="tiles" hidden></div><div id="actions" class="actions" hidden></div>';
const camEl = document.getElementById('cam');
const contentEl = document.getElementById('content');
const tilesEl = document.getElementById('tiles');
const actionsEl = document.getElementById('actions');
const slots = [0, 1, 2, 3].map(() => {
  const b = document.createElement('button');
  b.type = 'button'; b.hidden = true;
  actionsEl.appendChild(b);
  return b;
});
let tilesDrawn = false;

function setActions(list) {               // list: [label, action, cls]
  slots.forEach((b, i) => {
    const a = list[i];
    if (a) { b.hidden = false; b.textContent = a[0]; b.dataset.action = a[1]; b.className = a[2] || ''; }
    else { b.hidden = true; delete b.dataset.action; }
  });
  actionsEl.hidden = list.length === 0;
  actionsEl.classList.toggle('one', list.length === 1);
}

function drawTiles() {
  tilesEl.innerHTML = '<button type="button" class="tile wide scan" data-scan="1" autofocus><small>CAMERA · LOOK AT THE STATION CODE</small>Scan station QR</button>'
    + catalog.map(c =>
    `<button type="button" class="tile" data-load="${esc(c.id)}"><small>${esc(c.station.split(' · ')[0])}</small>${esc(c.short || c.title)}</button>`).join('');
  tilesDrawn = catalog.length > 0;
}

function batteryLine() {
  return ui.battery != null && ui.battery < 0.2 ? `<p class="warn">Glasses battery ${Math.round(ui.battery * 100)}%: finish and charge</p>` : '';
}

// Keep the current selection if it is still a visible button; otherwise select the screen's main button.
function ensureFocus() {
  const ae = document.activeElement;
  const ok = ae && ae.tagName === 'BUTTON' && app.contains(ae) && !ae.hidden && ae.offsetParent !== null;
  if (ok) return;
  const target = !tilesEl.hidden ? tilesEl.querySelector('button') : slots.find(b => !b.hidden);
  if (!target) return;
  target.focus({ preventScroll: true });
  // Some glasses builds apply focus only after the frame is painted: try again then.
  requestAnimationFrame(() => { if (document.activeElement !== target) target.focus({ preventScroll: true }); });
}

function render() {
  const t = trainer, p = t.procedure, s = t.currentStep();
  let h = '', acts = [], showTiles = false;

  if (ui.loading) {
    h = `<p class="meta">IntelliGuide</p><h1>Loading…</h1>`;
  } else if (t.state === STATES.FAULT) {
    h = `<p class="warn-big">Can't continue</p>
      <p class="meta">${esc(t.fault?.code)}</p><p class="text">${esc(t.fault?.message)}</p>
      <p class="text">Tell your supervisor.</p>`;
    acts = [['Back to list', 'home', 'primary']];
  } else if (t.state === STATES.IDLE && ui.scan) {
    const sc = ui.scan;
    if (sc.state === 'starting' || sc.state === 'scanning') {
      h = `<p class="meta">Scan station QR${sc.decoder ? ` · ${esc(sc.decoder)}` : ''}</p><h1>Look at the code</h1>
        <p class="text">Stand still, 30–60 cm from the station's QR code.</p>
        ${sc.note ? `<p class="warn">${esc(sc.note)}</p>` : ''}`;
      acts = [['Cancel', 'scanCancel', 'primary']];
    } else {
      const msg = {
        NO_CAMERA: ['No camera for Web Apps', 'These glasses don\'t give the app a camera yet (needs Meta\'s camera update and a verified developer account). Pick the training from the list.'],
        DENIED: ['Camera not allowed', 'Camera permission was refused. Allow it for IntelliGuide in the Meta AI app, or pick the training from the list.'],
        CAMERA_ERROR: ['Camera problem', 'The camera did not start. Try again, or pick the training from the list.'],
        TIMEOUT: ['No code found', 'No IntelliGuide QR code was seen. Move closer, hold still, and try again.'],
      }[sc.code] || ['Scan failed', sc.message || ''];
      h = `<p class="meta">Scan station QR</p><h1 class="warn-h">${esc(msg[0])}</h1><p class="text">${esc(msg[1])}</p>`;
      acts = [['Back to list', 'scanCancel', 'primary'], ['Try again', 'scan']];
    }
  } else if (t.state === STATES.IDLE) {
    h = `<p class="meta">IntelliGuide v${APP_VERSION} · ${mixLine()}</p><h2>Choose a training</h2>`;
    if (!tilesDrawn) drawTiles();
    showTiles = true;
  } else if (t.state === STATES.READY && agent?.offer()) {
    const o = agent.offer();
    h = `<p class="meta mixtask">Task from MIX · ${esc(o.task_id)}</p><h1>${esc(o.title)}</h1>
      <p class="text">${esc(o.station)} · ${p.steps.length} steps · from ${esc(o.requested_by)}</p>
      ${o.approved_by ? `<p class="okline">✓ Approved by ${esc(o.approved_by)}</p>` : ''}
      ${MACHINE_STATIONS.includes(o.station) ? '<p><span class="tag">MACHINE STATION · SUPERVISOR MUST BE PRESENT</span></p>' : ''}
      <p class="text">Read each step while standing still.</p>`;
    acts = [['Start', 'start', 'primary'], ['Decline', 'decline']];
  } else if (t.state === STATES.READY) {
    const here = ui.scanned && ui.scanned.procedureId === p.id ? `<span class="mx on">📍 scanned here</span> · ` : '';
    h = `<p class="meta">${here}${esc(p.station)}</p><h1>${esc(p.title)}</h1>
      <p class="text">${p.steps.length} steps · about ${esc(p.estMinutes ?? '?')} min</p>
      ${p.approved ? '' : '<p><span class="tag">TRAINING DRAFT · SUPERVISOR MUST BE PRESENT</span></p>'}
      <p class="text">Read each step while standing still. Pinch when it's done.</p>`;
    acts = [['Start', 'start', 'primary'], ['Back', 'home']];
  } else if (t.state === STATES.HAZARD_ACK || t.state === STATES.RUNNING) {
    const hz = t.state === STATES.HAZARD_ACK;
    const pct = (t.step / p.steps.length) * 100;
    const tid = agent?.offer()?.task_id;
    h = `<p class="meta">${esc(p.station.split(' · ')[0])} · step ${t.step + 1} of ${p.steps.length}${tid ? ` · ${esc(tid)}` : ''}</p>
      <div class="bar"><i style="width:${pct}%"></i></div>
      <h1>${esc(s.title)}</h1>
      ${hz ? `<p class="warn-big">⚠ Warning</p><p class="warn">${esc(s.hazard)}</p>` : `<p class="text">${esc(s.text)}</p>`}
      ${batteryLine()}`;
    acts = [[hz ? 'I understand' : 'Done ✓', 'confirm', 'primary'], ['Back', 'back'], ['Help', 'help'], ['Pause', 'pause']];
  } else if (t.state === STATES.PAUSED) {
    if (ui.confirmAbort) {
      h = `<h1>Stop this training?</h1><p class="text">Progress on this run will not be saved as complete.</p>`;
      acts = [['Keep going', 'cancelAbort', 'primary'], ['Stop', 'abort', 'danger']];
    } else {
      const r = t.pauseReason, cancel = agent?.offer()?.cancel;
      const why = {
        help: ['Help requested', 'Stay where you are, keep your hands away from the machine, and call your supervisor.'],
        display_sleep: ['Paused', 'The display went to sleep. Eyes on your surroundings. Resume when you\'re ready.'],
        mix_link_lost: ['MIX link lost', 'Stop and stay where you are. Resume only when your supervisor says it\'s safe.'],
        mix_auth_ended: ['MIX authorization ended', 'Stop and stay where you are. Tell your supervisor before you continue.'],
        mix_cancel: ['Task cancelled by MIX', `${cancel ? `${cancel}. ` : ''}Stop the training and tell your supervisor.`],
      }[r] || ['Paused', 'Eyes on your surroundings. Resume when you\'re ready.'];
      const ptid = agent?.offer()?.task_id;
      h = `<p class="meta">${esc(p.title)} · step ${t.step + 1} of ${p.steps.length}${ptid ? ` · ${esc(ptid)}` : ''}</p>
        <h1${r && r.startsWith('mix') ? ' class="warn-h"' : ''}>${esc(why[0])}</h1><p class="text">${esc(why[1])}</p>`;
      acts = r === 'mix_cancel' ? [['Stop training', 'askAbort', 'primary danger'], ['Resume', 'resume']]
                                : [['Resume', 'resume', 'primary'], ['Stop training', 'askAbort', 'danger']];
    }
  } else if (t.state === STATES.COMPLETE) {
    const m = t.metrics();
    const mine = readRuns().filter(r => r.procedureId === p.id);
    const last5 = mine.slice(-5), avg = last5.length ? last5.reduce((a, r) => a + r.activeS, 0) / last5.length : null;
    h = `<p class="ok-big">✓ Training complete</p><h2>${esc(p.title)}</h2>
      <div class="stats"><span>Time</span><b>${fmt(m.activeMs)}</b><span>Steps</span><b>${m.stepsConfirmed} / ${p.steps.length}</b>
        <span>Back / help</span><b>${m.backs} / ${m.helps}</b><span>Runs saved</span><b>${mine.length}${avg != null ? ` · avg ${fmt(avg * 1000)}` : ''}</b></div>
      <p class="meta">Recent runs (oldest → newest): ${mine.slice(-6).map(r => fmt(r.activeS * 1000)).join(' · ')}</p>
      ${agent?.lastOutcome?.outcome === 'completed' ? `<p class="okline">Reported to MIX · ${esc(agent.lastOutcome.task_id)}</p>` : ''}`;
    acts = [['Run again', 'again', 'primary'], ['Home', 'home']];
  } else if (t.state === STATES.ABORTED) {
    h = `<p class="warn-big">Training stopped</p><p class="text">Stopped at step ${t.step + 1} of ${p.steps.length}. Tell your supervisor why.</p>
      ${agent?.lastOutcome?.outcome === 'interrupted' ? `<p class="meta">Reported to MIX · ${esc(agent.lastOutcome.task_id)}</p>` : ''}`;
    acts = [['Start over', 'again', 'primary'], ['Home', 'home']];
  }

  contentEl.innerHTML = h;
  camEl.hidden = !(t.state === STATES.IDLE && ui.scan && ui.scan.state === 'scanning');
  tilesEl.hidden = !showTiles;
  app.classList.toggle('list', showTiles);
  setActions(acts);
  ensureFocus();
}

// The glasses ignore programmatic focus, so after each screen change nothing may be selected.
// When no button is selected: a pinch (Enter) presses the screen's main button, and the first
// swipe (arrow key) lands on the main button. When the wearer has selected a button, the
// glasses' own behaviour is left alone.
function mainButton() {
  return !tilesEl.hidden ? tilesEl.querySelector('button') : slots.find(b => !b.hidden);
}
function buttonSelected() {
  const ae = document.activeElement;
  return !!(ae && ae.tagName === 'BUTTON' && app.contains(ae) && !ae.hidden && ae.offsetParent !== null);
}
document.addEventListener('keydown', e => {
  if (buttonSelected() || e.repeat) return;
  const target = mainButton();
  if (!target) return;
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); target.click(); }
  else if (e.key.startsWith('Arrow')) { e.preventDefault(); target.focus({ preventScroll: true }); }
});

app.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.load) return void loadProcedure(b.dataset.load);
  if (b.dataset.scan) return void scanStation();
  const a = b.dataset.action;
  if (a === 'askAbort') { ui.confirmAbort = true; return render(); }
  if (a === 'cancelAbort') { ui.confirmAbort = false; return render(); }
  cmd[a]?.();
});

// Display sleep / app hidden → pause. Resuming is always an explicit choice.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (trainer.state === STATES.RUNNING || trainer.state === STATES.HAZARD_ACK)) {
    trainer.pause('display_sleep'); render();
  }
});

// Battery (feature-detected; not every browser has it)
navigator.getBattery?.().then(b => {
  const upd = () => {
    ui.battery = b.level;
    agent?.setBattery(b.level);
    if (b.level < 0.2 && !ui.lowBatteryShown) { ui.lowBatteryShown = true; log.push({ type: 'BATTERY_LOW', ts: new Date().toISOString(), level: b.level }); }
    render();
  };
  b.addEventListener('levelchange', upd); upd();
}).catch(() => {});

// ---------- agent interface (Step 4 will call these) ----------
window.IntelliGuide = Object.freeze({
  version: APP_VERSION,
  listProcedures: () => catalog.slice(),
  loadProcedure: id => loadProcedure(id),
  start: cmd.start, confirm: cmd.confirm, back: cmd.back, pause: cmd.pause,
  resume: cmd.resume, help: cmd.help, abort: cmd.abort, reset: cmd.again, home: cmd.home,
  scan: () => scanStation(), cancelScan: cmd.scanCancel, scanned: () => ui.scanned,
  status: () => ({ ...trainer.status(), agent: agent ? { state: agent.state, reason: agent.reason, task: agent.task?.id || null, connected: agent.connected } : null }),
  agent: () => agent,
  events: () => log.slice(),
  runs: () => readRuns(),
  on: fn => { const h = e => fn(e.detail); window.addEventListener('intelliguide:event', h); return () => window.removeEventListener('intelliguide:event', h); },
});

// ---------- debug panel (desktop only) ----------
function renderDebug() {
  const d = document.getElementById('debug');
  d.hidden = false;
  document.getElementById('mixlog').textContent = agent
    ? [`agent ${agent.state} · ${agent.reason}`, ...mixLog.slice(-6), ...agent.history.slice(-25).map(h => `${h.dir.padEnd(6)} ${(h.m.message_type || h.m.event || '').padEnd(18)} ${h.m.task_id || ''} ${h.m.decision || h.m.event || h.m.state || ''}`)].join('\n')
    : 'MIX off (?mix=0)';
  document.getElementById('log').textContent = log.slice(-40).map(e => `${e.ts.slice(11, 19)} ${e.type}${e.step ? ` s${e.step}` : ''}${e.reason ? ` (${e.reason})` : ''}`).join('\n');
  const runs = readRuns();
  document.getElementById('runs').textContent = runs.length ? runs.slice(-15).map(r => `${r.finishedAt.slice(11, 19)} ${r.procedureId} ${r.activeS}s backs=${r.backs} helps=${r.helps}`).join('\n') : '(none yet)';
}
if (DEBUG) {
  document.getElementById('copyRuns').onclick = async () => {
    const runs = readRuns(), cols = ['procedureId', 'version', 'finishedAt', 'totalS', 'activeS', 'steps', 'backs', 'helps', 'pauses'];
    const csv = [cols.join(','), ...runs.map(r => cols.map(c => r[c]).join(','))].join('\n');
    try { await navigator.clipboard.writeText(csv); } catch (_) { document.getElementById('runs').textContent = csv; }
  };
  document.getElementById('clearRuns').onclick = () => { try { localStorage.removeItem(RUNS_KEY); } catch (_) {} renderDebug(); };
  renderDebug();
}

// ---------- boot ----------
// ---------- station QR scanning (v2.1) ----------
let scanner = null, scanTimer = null;
function stopScan() { clearTimeout(scanTimer); scanTimer = null; scanner?.stop(); scanner = null; }
async function scanStation() {
  if (trainer.state !== STATES.IDLE) return { ok: false, error: 'INVALID_IN_STATE' };
  stopScan();
  ui.scan = { state: 'starting' }; render();
  log.push({ type: 'SCAN_STARTED', ts: new Date().toISOString() });
  const ids = catalog.map(c => c.id);
  try {
    scanner = await startScan({
      video: camEl,
      onCode: text => {
        const hit = parseStationCode(text, ids);
        if (!hit) { ui.scan = { ...ui.scan, note: 'That code is not an IntelliGuide station.' }; render(); return false; }
        clearTimeout(scanTimer);
        ui.scan = null; ui.scanned = hit;
        const ev = { type: 'STATION_SCANNED', ts: new Date().toISOString(), station: hit.station, procedureId: hit.procedureId };
        log.push(ev);
        window.dispatchEvent(new CustomEvent('intelliguide:event', { detail: ev }));
        agent?.setLocation({ station: hit.station, procedure_id: hit.procedureId, source: 'qr' });
        scanner = null;
        loadProcedure(hit.procedureId);
        return true;
      },
    });
    if (!ui.scan) return { ok: true };                 // found on the very first frame
    ui.scan = { state: 'scanning', decoder: scanner.decoder }; render();
    scanTimer = setTimeout(() => { stopScan(); ui.scan = { state: 'failed', code: 'TIMEOUT' }; render(); }, 25000);
    return { ok: true };
  } catch (e) {
    stopScan();
    ui.scan = { state: 'failed', code: e.code || 'CAMERA_ERROR', message: e.message };
    log.push({ type: 'SCAN_FAILED', ts: new Date().toISOString(), code: ui.scan.code, message: e.message });
    render();
    return { ok: false, error: ui.scan.code };
  }
}

async function startAgent() {
  const [profile, kidx] = await Promise.all([fetchJson('agent/profile.json'), fetchJson('knowledge/index.json').catch(() => ({ objects: [] }))]);
  const procedures = {};
  await Promise.all(catalog.map(async c => {
    try { const p = await fetchJson(`procedures/${c.id}.json`); const v = validateProcedure(p); procedures[c.id] = { ok: v.ok, procedure: p, errors: v.errors }; }
    catch (e) { procedures[c.id] = { ok: false, procedure: null, errors: [e.message] }; }
  }));
  const base = new URL('.', location.href).href;
  const knowledge = (kidx.objects || []).map(k => ({ ...k, url: /^https?:/.test(k.url) ? k.url : base + k.url }));
  let lastKey = '';
  agent = new GlassesAgent({
    profile, procedures, knowledge,
    topics: topics(MIX_NS, profile.identity.agent_id),
    machine,
    publish: (tp, m, o) => link.publish(tp, m, o),
    hooks: {
      disconnect: why => link?.disconnect(why),
      change: a => {
        const key = `${a.state}|${a.reason}|${a.connected}|${a.offer()?.task_id || ''}|${a.offer()?.cancel || ''}`;
        if (key !== lastKey) { lastKey = key; render(); }
        if (DEBUG) renderDebug();
      },
    },
  });
  if (ui.battery != null) agent.setBattery(ui.battery);
  trainer.on(ev => agent.onTrainerEvent(ev));
  link = startMixLink({ agent, ns: MIX_NS, broker: MIX_BROKER, log: s => { mixLog.push(`${new Date().toISOString().slice(11, 19)} ${s}`); if (mixLog.length > 50) mixLog.shift(); } });
  setInterval(() => agent.tick(), 1000);
}

function mixLine() {
  if (!MIX_ON) return 'swipe to move · pinch to select';
  if (!agent || !agent.connected) return '<span class="mx off">○ MIX offline</span>';
  const label = { AVAILABLE: 'MIX ● ready for tasks', AWAITING_APPROVAL: 'MIX ◐ task waiting for approval', AWAITING_INFO: 'MIX ◐ task waiting for info',
    UNAVAILABLE: `MIX ○ ${agent.reason}`, COMPLETED: 'MIX ● task reported', PREPARING: 'MIX ◐ preparing task' }[agent.state] || `MIX ● ${agent.state.toLowerCase()}`;
  return `<span class="mx ${agent.state === 'UNAVAILABLE' ? 'off' : 'on'}">${esc(label)}</span>`;
}

(async () => {
  render();
  await loadCatalog();
  if (MIX_ON && trainer.state !== STATES.FAULT) startAgent().catch(e => { mixLog.push(`agent failed to start: ${e.message}`); render(); });
  const want = params.get('procedure');
  if (want && trainer.state !== STATES.FAULT) await loadProcedure(want);
  render();
})();
