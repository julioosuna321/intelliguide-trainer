// Task Board page for the simulated MIX. Renders MixSimulator state; all logic lives in mix-sim.js.
import { MixSimulator, SCENARIOS } from './mix-sim.js';
import { DEFAULT_NS, PUBLIC_BROKERS } from './mix-topics.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const qs = new URLSearchParams(location.search);
const store = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch (_) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} } };

$('broker').value = qs.get('broker') || store.get('mix.broker', PUBLIC_BROKERS[0]);
$('ns').value = qs.get('ns') || store.get('mix.ns', DEFAULT_NS);
$('approver').value = store.get('mix.approver', '');
$('approver').oninput = e => store.set('mix.approver', e.target.value);

let client = null, mix = null, pending = false;
const schedule = () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; render(); }); } };

function connect() {
  const url = $('broker').value.trim(), ns = $('ns').value.trim() || DEFAULT_NS;
  store.set('mix.broker', url); store.set('mix.ns', ns);
  client?.end(true);
  mix = new MixSimulator({
    ns, leaseSeconds: Number(qs.get('lease') || 120),
    publish: (tp, m, o = {}) => client.publish(tp, JSON.stringify(m), { qos: 1, retain: !!o.retain }),
    onChange: schedule,
  });
  window.MIX = mix;                                    // for tests and the browser console
  window.MIX_SCENARIOS = SCENARIOS;
  setConn('connecting…', 'wait');
  client = window.mqtt.connect(url, { clientId: `mix-sim-${Math.random().toString(16).slice(2, 8)}`, clean: true, keepalive: 20, connectTimeout: 8000, reconnectPeriod: 4000 });
  client.on('connect', () => { setConn(`connected · ${ns}`, 'ok'); client.subscribe(`${ns}/#`, { qos: 1 }); });
  client.on('message', (tp, payload) => { let m; try { m = JSON.parse(payload.toString()); } catch (_) { return; } mix.onMessage(tp, m); });
  client.on('close', () => setConn('disconnected (retrying)', 'bad'));
  client.on('error', e => setConn(`error: ${e.message}`, 'bad'));
  render();
}
function setConn(text, cls) { $('mixconn').textContent = text; $('mixconn').className = `pill ${cls}`; }

$('reconnect').onclick = connect;
$('outage').onchange = e => { if (mix) { mix.online = !e.target.checked; schedule(); } };

// ---------- presets and custom tasks ----------
$('presets').innerHTML = SCENARIOS.map((s, i) => `<button data-p="${i}">${esc(s.label)}<small>${esc(s.task.target_capability)}</small></button>`).join('');
$('presets').onclick = e => { const b = e.target.closest('button[data-p]'); if (b && mix) mix.postTask(structuredClone(SCENARIOS[+b.dataset.p].task)); };
$('f-post').onclick = () => {
  if (!mix) return;
  let params;
  try { params = JSON.parse($('f-params').value || '{}'); $('f-err').textContent = ''; }
  catch (e) { $('f-err').textContent = `Parameters are not valid JSON: ${e.message}`; return; }
  mix.postTask({ target_capability: $('f-cap').value, parameters: params, priority: $('f-pri').value, requested_by: $('f-by').value || 'operations_agent', target_agent: $('f-target').value.trim() || undefined });
};

// ---------- knowledge ----------
$('kask').onclick = () => { if (!mix) return; const id = Object.keys(mix.agents)[0] || 'agent-xr-glasses-01'; mix.askKnowledge(id, $('kq').value.trim()); };

// ---------- log export ----------
$('export').onclick = () => {
  const blob = new Blob([JSON.stringify(mix?.log || [], null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `mix-log-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.json`; a.click();
};
$('clear').onclick = () => { if (mix) { mix.log = []; schedule(); } };
$('filter').oninput = schedule;

// ---------- actions inside rendered lists ----------
document.body.addEventListener('click', e => {
  const b = e.target.closest('button[data-act]');
  if (!b || !mix) return;
  const { act, id, task } = b.dataset;
  if (act === 'revoke') mix.revoke(id);
  if (act === 'restore') { mix.restore(id); }
  if (act === 'expire') mix.letExpire(id);
  if (act === 'cancel') mix.cancel(task, id);
  if (act === 'approve' || act === 'deny') {
    const who = $('approver').value.trim();
    if (!who) { $('approver').focus(); $('approver').style.borderColor = 'var(--red)'; return; }
    $('approver').style.borderColor = '';
    const note = b.closest('.apr').querySelector('input.note-in')?.value || '';
    mix.decide(id, act === 'approve' ? 'approved' : 'denied', who, note);
  }
  if (act === 'info') {
    const box = b.closest('td'), params = {};
    box.querySelectorAll('[data-field]').forEach(x => { if (x.value.trim()) params[x.dataset.field] = x.value.trim(); });
    if (Object.keys(params).length) mix.sendInfo(task, params);
  }
});

// ---------- rendering ----------
const statePill = st => {
  const cls = { AVAILABLE: 'ok', COMPLETED: 'ok', RUNNING: 'info', READY: 'info', PREPARING: 'info', PAUSED: 'wait', AWAITING_APPROVAL: 'wait', AWAITING_INFO: 'wait', UNAVAILABLE: 'bad', FAULTED: 'bad', OFFLINE: 'mute' }[st] || 'mute';
  return `<span class="pill ${cls}">${esc(st || 'unknown')}</span>`;
};
const decisionPill = d => {
  const cls = { accept: 'ok', completed: 'ok', approved: 'ok', ready: 'info', started: 'info', progress: 'info', resumed: 'info', hazard_acknowledged: 'info', request_info: 'wait', request_approval: 'wait', paused: 'wait', help_requested: 'wait', cancel_requested: 'wait', reject: 'bad', unavailable: 'bad', interrupted: 'bad', failed: 'bad', declined: 'bad', withdrawn: 'bad', cancelled: 'bad' }[d] || 'mute';
  return `<span class="pill ${cls}">${esc(String(d || 'posted').replace(/_/g, ' '))}</span>`;
};
const t = iso => (iso ? new Date(iso).toLocaleTimeString([], { hour12: false }) : '');

function render() {
  if (!mix) return;
  // Agents
  const ids = Object.keys(mix.agents);
  $('agents').className = ids.length ? '' : 'empty';
  $('agents').innerHTML = ids.length ? ids.map(id => {
    const a = mix.agents[id], st = a.status || {}, idn = a.identity || {};
    const caps = (a.capabilities?.capabilities || []).map(c => `<span class="chip">${esc(c.id)}</span>`).join('');
    return `<div class="agent">
      <div class="top"><b>${esc(idn.name || id)}</b>${statePill(st.state)}${a.revoked ? '<span class="pill bad">REVOKED</span>' : ''}${a.lease ? `<span class="pill ok">authorized until ${t(a.lease.expires_at)}</span>` : '<span class="pill mute">no authorization</span>'}</div>
      <div class="kv"><span>Agent / machine</span><div>${esc(id)} · ${esc(idn.machine_id || '')}</div>
        <span>Model</span><div>${esc(idn.model || '')}</div>
        <span>Status</span><div>${esc(st.reason || '')}${st.task_id ? ` · ${esc(st.task_id)}` : ''}${st.step ? ` · step ${st.step}/${st.total_steps}` : ''}${st.battery != null ? ` · battery ${st.battery}%` : ''} <span class="note">${t(st.timestamp)}</span></div>
        <span>Location</span><div>${a.location ? `📍 ${esc(a.location.station)} · scanned ${t(a.location.at)}${a.location.procedure_id ? ` · ${esc(a.location.procedure_id)}` : ''}` : '<span class="note">no station scanned yet</span>'}</div>
        <span>Capabilities</span><div class="chips">${caps || '<span class="note">not published</span>'}</div></div>
      <div class="row"><button class="sm no" data-act="revoke" data-id="${esc(id)}">Revoke authorization</button><button class="sm" data-act="expire" data-id="${esc(id)}">Stop renewing (let it expire)</button>${a.revoked ? `<button class="sm" data-act="restore" data-id="${esc(id)}">Allow check-in again</button>` : ''}</div>
    </div>`;
  }).join('') : 'Waiting for agents. Open the IntelliGuide app on the glasses.';

  // Approvals
  const open = Object.entries(mix.approvals).filter(([, a]) => !a.decision);
  $('approvals').className = open.length ? '' : 'empty';
  $('approvals').innerHTML = open.length ? open.map(([id, a]) => `<div class="apr">
      <div><b>${esc(a.request.task_id)}</b> · ${esc(a.request.summary)}</div>
      <div class="note">${esc(a.request.reason)} · from ${esc(a.request.agent_id)} · expires ${t(a.request.expires_at)}</div>
      <div class="row"><input class="note-in" placeholder="Note (optional)" style="flex:1"><button class="go" data-act="approve" data-id="${esc(id)}">Approve</button><button class="no" data-act="deny" data-id="${esc(id)}">Deny</button></div>
    </div>`).join('') : 'No approvals waiting.';

  // Tasks
  const tasks = Object.entries(mix.tasks).reverse();
  $('tasks').className = tasks.length ? '' : 'empty';
  $('tasks').innerHTML = tasks.length ? `<table><thead><tr><th>Task</th><th>Request</th><th>Agent response</th><th>Latest</th><th></th></tr></thead><tbody>${tasks.map(([id, k]) => {
    const r = k.responses.at(-1), u = k.updates.at(-1), req = k.request || {};
    const prog = [...k.updates].reverse().find(x => x.event === 'progress');
    const pct = u?.event === 'completed' ? 100 : (prog?.percent || 0);
    const info = r?.decision === 'request_info' && !(u && u.event) ? `<div style="margin-top:6px">${(r.missing || []).map(f => {
      const allowed = r.allowed?.[f];
      return allowed ? `<select data-field="${esc(f)}" style="font-size:12px"><option value="">${esc(f)}…</option>${allowed.map(v => `<option>${esc(v)}</option>`).join('')}</select>`
                     : `<input data-field="${esc(f)}" placeholder="${esc(f)}" style="font-size:12px;padding:4px">`;
    }).join(' ')} <button class="sm pri" data-act="info" data-task="${esc(id)}">Send info</button></div>` : '';
    const live = u && ['ready', 'started', 'progress', 'paused', 'resumed', 'hazard_acknowledged', 'help_requested', 'approved'].includes(u.event);
    return `<tr><td><b>${esc(id)}</b><div class="why">${t(req.timestamp)}</div></td>
      <td><span class="chip">${esc(req.target_capability || '?')}</span><div class="why">${esc(JSON.stringify(req.parameters || {}))}${req.priority && req.priority !== 'normal' ? ` · ${esc(req.priority)}` : ''}</div></td>
      <td>${r ? decisionPill(r.decision) : '<span class="pill mute">no reply</span>'}<div class="why">${esc(r?.reason || '')}</div>${info}</td>
      <td>${u ? decisionPill(u.event) : ''}<div class="why">${esc(u?.reason || u?.detail || (u?.step ? `step ${u.step}/${u.total_steps}` : ''))}${u?.reported_late ? ' · reported after reconnect' : ''}</div>${u ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}</td>
      <td>${live && r ? `<button class="sm no" data-act="cancel" data-task="${esc(id)}" data-id="${esc(r.agent_id)}">Cancel</button>` : ''}</td></tr>`;
  }).join('')}</tbody></table>` : 'No tasks yet.';

  // Knowledge
  const kn = mix.knowledge.slice().reverse();
  $('know').className = kn.length ? '' : 'empty';
  $('know').innerHTML = kn.length ? kn.slice(0, 12).map(k => k.message_type === 'knowledge_record'
    ? `<div style="border-left:3px solid var(--green);padding:4px 10px;margin:6px 0"><b>Run record · ${esc(k.task_id)}</b> ${decisionPill(k.outcome)} <span class="note">${t(k.timestamp)}</span>
        <div class="note">${esc(k.program || '')} · ${esc(k.station || '')}${k.metrics ? ` · ${k.metrics.active_s}s active · ${k.metrics.steps} steps · backs ${k.metrics.backs} · help ${k.metrics.helps}` : ''}${k.approval ? ` · approved by ${esc(k.approval.decided_by)}` : ''}</div>
        <ul class="know">${(k.observations || []).map(o => `<li>${esc(o)}</li>`).join('')}</ul></div>`
    : `<div style="border-left:3px solid var(--blue);padding:4px 10px;margin:6px 0"><b>Knowledge response</b> ${k.topic ? `for “${esc(k.topic)}”` : '(index)'} <span class="note">${t(k.timestamp)}</span>
        <ul class="know">${(k.results || []).map(r => `<li><span class="chip">${esc(r.ko_id)}</span> <a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a> <span class="note">${esc(r.type)} v${esc(r.version)}</span></li>`).join('') || `<li>${esc(k.note || 'No results')}</li>`}</ul></div>`).join('') : 'No knowledge requested yet. Run records appear here after each task.';

  // Log
  const f = $('filter').value.trim().toLowerCase();
  const rows = mix.log.slice().reverse().filter(l => !f || `${l.topic} ${l.m.message_type} ${l.m.task_id || ''} ${l.m.event || ''} ${l.m.decision || ''}`.toLowerCase().includes(f));
  $('count').textContent = `${mix.log.length} messages`;
  const openSet = new Set([...document.querySelectorAll('#log details[open]')].map(d => d.dataset.k));
  $('log').innerHTML = rows.slice(0, 250).map(l => {
    const k = `${l.at}|${l.topic}|${l.m.message_id || l.m.timestamp}`;
    const sub = l.m.decision || l.m.event || l.m.state || l.m.task_id || '';
    return `<details data-k="${esc(k)}"${openSet.has(k) ? ' open' : ''}><summary><span>${t(l.at)}</span><span class="mt ${esc(l.m.message_type)}">${esc(l.m.message_type || '?')}</span><span class="tp">${esc(sub)} · ${esc(l.topic.slice($('ns').value.length + 1))}</span></summary><pre>${esc(JSON.stringify(l.m, null, 2))}</pre></details>`;
  }).join('') || '<div class="empty" style="padding:10px">No messages yet.</div>';
}

connect();
