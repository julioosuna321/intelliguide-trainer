// IntelliGuide Glasses Agent — the Machine Agent layer (Assignment 4).
// Deterministic: no DOM, no network. Runs in the glasses app and in Node tests.
//
// It sits between MIX (tasks, approvals, authorization) and the approved deterministic program
// (the Trainer state machine). It never invents instructions: it only loads approved procedure
// files, or shows the task text it was given inside a fixed, validated 2-step template.

import { STATES as TS, validateProcedure, LIMITS } from './trainer-core.js';

export const AGENT_STATES = Object.freeze({
  OFFLINE: 'OFFLINE',                   // not connected to MIX (MIX sees this through the last will)
  AVAILABLE: 'AVAILABLE',               // authorized, idle, can take a task
  PREPARING: 'PREPARING',               // task accepted, loading and validating the program
  AWAITING_INFO: 'AWAITING_INFO',       // asked the requester for missing parameters
  AWAITING_APPROVAL: 'AWAITING_APPROVAL', // asked a supervisor to approve
  READY: 'READY',                       // program loaded and offered to the wearer
  RUNNING: 'RUNNING',                   // wearer is working through the steps
  PAUSED: 'PAUSED',                     // paused (wearer, help, MIX link lost, authorization ended)
  COMPLETED: 'COMPLETED',               // task finished (reported, then back to AVAILABLE)
  FAULTED: 'FAULTED',                   // program failed validation or could not load
  UNAVAILABLE: 'UNAVAILABLE',           // connected but cannot take tasks (no authorization, low battery)
});
const S = AGENT_STATES;

export const DECISIONS = Object.freeze({
  ACCEPT: 'accept', REJECT: 'reject', REQUEST_INFO: 'request_info',
  REQUEST_APPROVAL: 'request_approval', UNAVAILABLE: 'unavailable',
});
const D = DECISIONS;

export const MACHINE_STATIONS = Object.freeze(['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
export const ALL_STATIONS = Object.freeze(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'Desk']);
export const DEFAULTS = Object.freeze({
  heartbeatMs: 20_000,        // heartbeat renews the MIX authorization lease
  checkinRetryMs: 30_000,     // re-check-in while not authorized
  approvalTimeoutMs: 300_000, // supervisor has 5 min, then the task is rejected
  infoTimeoutMs: 300_000,     // requester has 5 min to send missing info
  offerTimeoutMs: 180_000,    // wearer has 3 min to start or decline
  minBattery: 0.2,
  maxEstMinutes: 30,
});

export function stationOf(procedureId) {
  const m = /^s(\d)-/.exec(procedureId || '');
  return m ? `S${m[1]}` : 'Desk';
}

const IDLE_TRAINER = new Set([TS.IDLE, TS.COMPLETE, TS.ABORTED]);
const ACTIVE_TRAINER = new Set([TS.RUNNING, TS.HAZARD_ACK, TS.PAUSED]);
const isStr = v => typeof v === 'string' && v.trim().length > 0;
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'x';

// ---------------------------------------------------------------------------------------------
// Task evaluation (pure). Returns null when the task is addressed to another agent.
// ctx: { agentId, profile, authorized, busy (string|null), battery (0..1|null),
//        procedures: { [id]: { ok, procedure, errors } }, config }
// ---------------------------------------------------------------------------------------------
export function evaluateTask(task, ctx) {
  const cfg = { ...DEFAULTS, ...(ctx.config || {}) };
  const out = (decision, code, reason, extra = {}) => ({ decision, code, reason, ...extra });

  if (task && isStr(task.target_agent) && task.target_agent !== ctx.agentId) return null;

  // 1. Is the request well formed?
  if (!task || typeof task !== 'object' || task.message_type !== 'task_request' || !isStr(task.task_id) || !isStr(task.target_capability))
    return out(D.REJECT, 'MALFORMED', 'A task_request needs message_type "task_request", a task_id and a target_capability.');
  if (task.task_id.length > 64) return out(D.REJECT, 'MALFORMED', 'task_id is longer than 64 characters.');

  // 2. Does it match a capability?
  const caps = (ctx.profile?.capabilities || []).map(c => c.id);
  if (!caps.includes(task.target_capability))
    return out(D.REJECT, 'UNSUPPORTED_CAPABILITY',
      `The XR glasses cannot "${task.target_capability}". They guide people; they do not move material or control machines. Supported: ${caps.join(', ')}.`,
      { supported: caps });

  // 3. Safety tasks are never accepted.
  if (['emergency', 'safety_stop', 'estop'].includes(String(task.priority || '').toLowerCase()))
    return out(D.REJECT, 'SAFETY_TASK', 'The glasses are not a safety device. Use the machine\'s own emergency stop.');

  if (task.target_capability === 'provide_knowledge')
    return out(D.ACCEPT, 'OK', 'Knowledge request accepted.', { plan: { kind: 'knowledge', topic: task.parameters?.topic || '' } });

  // 4. Is the agent authorized and free?
  if (!ctx.authorized) return out(D.UNAVAILABLE, 'NOT_AUTHORIZED', 'No valid MIX authorization. The agent must check in again.');
  if (ctx.busy) return out(D.UNAVAILABLE, 'BUSY', `Busy: ${ctx.busy}.`);
  if (ctx.battery != null && ctx.battery < cfg.minBattery)
    return out(D.UNAVAILABLE, 'LOW_BATTERY', `Glasses battery is ${Math.round(ctx.battery * 100)}%, below the ${Math.round(cfg.minBattery * 100)}% limit.`);

  const p = task.parameters && typeof task.parameters === 'object' ? task.parameters : {};

  if (task.target_capability === 'train_operator') {
    const allowed = Object.keys(ctx.procedures || {});
    // 5. Is the required information present?
    if (!isStr(p.procedure_id))
      return out(D.REQUEST_INFO, 'MISSING_INFO', 'Which training? Send parameters.procedure_id.', { missing: ['procedure_id'], allowed: { procedure_id: allowed } });
    // 6. Is it an approved program, and is it ready?
    if (!allowed.includes(p.procedure_id))
      return out(D.REJECT, 'UNKNOWN_PROGRAM', `"${p.procedure_id}" is not an approved procedure. Approved: ${allowed.join(', ')}.`, { allowed: { procedure_id: allowed } });
    const pr = ctx.procedures[p.procedure_id];
    if (!pr.ok) return out(D.UNAVAILABLE, 'PROGRAM_NOT_READY', `Procedure "${p.procedure_id}" failed validation: ${(pr.errors || []).join('; ')}.`);
    // 7. Within approved limits?
    const est = Number(pr.procedure.estMinutes || 0);
    if (est > cfg.maxEstMinutes) return out(D.REJECT, 'OUTSIDE_LIMITS', `Estimated ${est} min is above the ${cfg.maxEstMinutes} min limit for one session.`);
    const station = stationOf(p.procedure_id);
    const plan = { kind: 'procedure', procedure_id: p.procedure_id, station, title: pr.procedure.title, trainee: isStr(p.trainee) ? p.trainee.trim().slice(0, 40) : null };
    // 8. Is human approval required?
    if (MACHINE_STATIONS.includes(station))
      return out(D.REQUEST_APPROVAL, 'APPROVAL_REQUIRED', `Training at machine station ${station} is a training draft: a supervisor must approve and be present.`, { plan, approval: { role: 'supervisor' } });
    return out(D.ACCEPT, 'OK', `Desk training "${pr.procedure.title}" accepted. It will be offered to the wearer.`, { plan });
  }

  if (task.target_capability === 'assign_operator_task') {
    const missing = ['station', 'instruction'].filter(k => !isStr(p[k]));
    if (missing.length)
      return out(D.REQUEST_INFO, 'MISSING_INFO', `Missing: ${missing.join(', ')}.`, { missing, allowed: { station: ALL_STATIONS.slice() } });
    const station = p.station.trim();
    if (!ALL_STATIONS.includes(station))
      return out(D.REJECT, 'UNKNOWN_STATION', `"${station}" is not a Phase 1 station. Use one of: ${ALL_STATIONS.join(', ')}.`, { allowed: { station: ALL_STATIONS.slice() } });
    if (p.instruction.length > LIMITS.textMax)
      return out(D.REJECT, 'OUTSIDE_LIMITS', `The instruction is ${p.instruction.length} characters; the display limit is ${LIMITS.textMax}.`);
    if (p.hazard != null && (!isStr(p.hazard) || p.hazard.length > LIMITS.hazardMax))
      return out(D.REJECT, 'OUTSIDE_LIMITS', `The hazard text must be 1–${LIMITS.hazardMax} characters.`);
    const proc = assignmentProcedure(task, station, p, ctx.agentId);
    const v = validateProcedure(proc);
    if (!v.ok) return out(D.REJECT, 'OUTSIDE_LIMITS', `The task does not fit the display: ${v.errors.join('; ')}.`);
    const plan = { kind: 'assignment', station, title: proc.title, procedure: proc, operator: isStr(p.operator) ? p.operator.trim().slice(0, 40) : null };
    if (MACHINE_STATIONS.includes(station))
      return out(D.REQUEST_APPROVAL, 'APPROVAL_REQUIRED', `The task sends the operator to machine station ${station}: a supervisor must approve.`, { plan, approval: { role: 'supervisor' } });
    return out(D.ACCEPT, 'OK', `Task at ${station} accepted. It will be offered to the wearer.`, { plan });
  }

  return out(D.REJECT, 'UNSUPPORTED_CAPABILITY', `No handler for "${task.target_capability}".`);
}

// Fixed 2-step template for Case 2 tasks. The instruction text is shown exactly as given.
export function assignmentProcedure(task, station, p) {
  const from = String(task.requested_by || 'MIX').slice(0, 40);
  const steps = [
    { id: 't1', title: `Go to ${station}`, text: `Task ${String(task.task_id).slice(0, 30)} from ${from}. Walk to ${station}, then stop before reading the next step.` },
    { id: 't2', title: 'Do the task', text: p.instruction.trim(), ...(isStr(p.hazard) ? { hazard: p.hazard.trim() } : {}) },
  ];
  return {
    id: `task-${slug(task.task_id)}`, title: `MIX task at ${station}`, station: `${station} · MIX task`,
    version: 'mix-task', approved: !MACHINE_STATIONS.includes(station), estMinutes: null, steps,
  };
}

// ---------------------------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------------------------
export class GlassesAgent {
  /**
   * @param {object} o
   * @param {object} o.profile   agent/profile.json
   * @param {object} o.topics    result of topics(ns, agentId)
   * @param {object} o.machine   { state(), load(proc), unload(), pause(reason), status() }
   * @param {function} o.publish (topic, message, { retain }) => void
   * @param {function} [o.now]
   * @param {object} [o.procedures] { [id]: { ok, procedure, errors } }
   * @param {Array}  [o.knowledge]  Knowledge Object index entries
   * @param {object} [o.config]
   * @param {object} [o.hooks] { disconnect(reason), change(agent) }
   */
  constructor(o) {
    this.profile = o.profile;
    this.id = o.profile.identity.agent_id;
    this.t = o.topics;
    this.machine = o.machine;
    this.publishRaw = o.publish;
    this.now = o.now || (() => Date.now());
    this.procedures = o.procedures || {};
    this.knowledge = o.knowledge || [];
    this.cfg = { ...DEFAULTS, ...(o.config || {}) };
    this.hooks = o.hooks || {};
    this.connected = false;
    this.session = null;            // { token, expiresAt }
    this.authNote = 'not checked in';
    this.task = null;               // the one task this agent holds
    this.battery = null;
    this.seq = 0;
    this.lastHeartbeat = 0;
    this.lastCheckin = 0;
    this.pendingReports = [];       // events that happened while MIX was unreachable
    this.history = [];              // decisions and updates, for the debug view and tests
    this.lastStatusKey = '';
    this.lastOutcome = null;      // { outcome, task_id } of the last finished task
    this.closing = false;         // authorization ended; disconnecting
    this.location = null;         // last scanned station { station, procedure_id, source, at }
    this.state = S.OFFLINE;
    this.reason = 'not connected';
  }

  // ---------- helpers ----------
  iso() { return new Date(this.now()).toISOString(); }
  msg(type, body = {}) {
    return { message_type: type, message_id: `${this.id}-${++this.seq}`, agent_id: this.id, timestamp: this.iso(), ...body };
  }
  publish(topic, m, opts = {}) {
    this.history.push({ dir: 'out', topic, m });
    if (this.history.length > 400) this.history.shift();
    if (!this.connected) return false;
    try { this.publishRaw(topic, m, opts); return true; } catch (_) { return false; }
  }
  authorized() { return !!(this.session && this.now() < this.session.expiresAt); }
  trainerState() { try { return this.machine.state(); } catch (_) { return TS.FAULT; } }

  busyReason() {
    const k = this.task;
    if (k) {
      if (!this.authorized() && k.phase === 'offered') return [S.UNAVAILABLE, `${this.authNote}; ${k.id} on hold`];
      if (k.phase === 'awaiting_info') return `waiting for information on ${k.id}`;
      if (k.phase === 'awaiting_approval') return `waiting for supervisor approval on ${k.id}`;
      return `working on ${k.id}`;
    }
    const ts = this.trainerState();
    if (ts === TS.FAULT) return 'the program is faulted';
    if (!IDLE_TRAINER.has(ts)) return 'a local training is in progress on the glasses';
    return null;
  }

  // ---------- derived state ----------
  derive() {
    const ts = this.trainerState(), k = this.task;
    if (!this.connected) return [S.OFFLINE, 'not connected to MIX'];
    if (ts === TS.FAULT) return [S.FAULTED, 'program fault'];
    if (k) {
      if (!this.authorized() && k.phase === 'offered') return [S.UNAVAILABLE, `${this.authNote}; ${k.id} on hold`];
      if (k.phase === 'awaiting_info') return [S.AWAITING_INFO, `waiting for: ${k.missing.join(', ')}`];
      if (k.phase === 'awaiting_approval') return [S.AWAITING_APPROVAL, 'waiting for supervisor approval'];
      if (k.phase === 'preparing') return [S.PREPARING, 'loading the program'];
      if (ts === TS.READY) return [S.READY, 'offered to the wearer'];
      if (ts === TS.RUNNING || ts === TS.HAZARD_ACK) return [S.RUNNING, `step ${this.machine.status().step} of ${this.machine.status().totalSteps}`];
      if (ts === TS.PAUSED) return [S.PAUSED, this.machine.status().pauseReason || 'paused'];
    }
    if (!this.authorized()) return [S.UNAVAILABLE, this.authNote];
    if (ts === TS.COMPLETE && this.lastOutcome?.outcome === 'completed')
      return [S.COMPLETED, `${this.lastOutcome.task_id} completed; ready for the next task`];
    if (ts === TS.READY) return [S.READY, 'local training selected'];
    if (ts === TS.RUNNING || ts === TS.HAZARD_ACK) return [S.RUNNING, 'local training'];
    if (ts === TS.PAUSED) return [S.PAUSED, 'local training paused'];
    if (this.battery != null && this.battery < this.cfg.minBattery) return [S.UNAVAILABLE, 'battery low'];
    return [S.AVAILABLE, 'ready for tasks'];
  }

  sync(force = false) {
    const [state, reason] = this.derive();
    this.state = state; this.reason = reason;
    const key = `${state}|${reason}|${this.task?.id || ''}`;
    if (force || key !== this.lastStatusKey) {
      this.lastStatusKey = key;
      this.publishStatus();
    }
    this.hooks.change?.(this);
  }

  statusMessage() {
    const st = (() => { try { return this.machine.status(); } catch (_) { return {}; } })();
    return this.msg('status', {
      state: this.state, reason: this.reason,
      task_id: this.task?.id || null,
      program: st.procedureId || null, step: st.step ?? null, total_steps: st.totalSteps ?? null,
      battery: this.battery != null ? Math.round(this.battery * 100) : null,
      location: this.location || null,
      authorized_until: this.session ? new Date(this.session.expiresAt).toISOString() : null,
    });
  }
  publishStatus() { this.publish(this.t.status, this.statusMessage(), { retain: true }); }

  // ---------- connection lifecycle ----------
  onConnected() {
    this.connected = true;
    this.closing = false;
    this.publish(this.t.identity, this.msg('identity', { identity: this.profile.identity }), { retain: true });
    this.publish(this.t.capabilities, this.msg('capabilities', {
      capabilities: this.profile.capabilities, not_capable_of: this.profile.not_capable_of,
      unavailable_when: this.profile.unavailable_when, safety: this.profile.safety,
    }), { retain: true });
    this.checkIn();
    // Report anything that happened while we were cut off.
    const queued = this.pendingReports.splice(0);
    queued.forEach(r => this.publish(r.topic, { ...r.m, reported_late: true, reported_at: this.iso() }));
    // Messages sent into a connection that had silently died are lost, so always re-state the
    // task after reconnecting: MIX then knows exactly where the task stands.
    if (this.task) {
      const st = this.machine.status();
      this.update(this.task, 'resync', { phase: this.task.phase, program_state: st.state, step: st.step, total_steps: st.totalSteps,
        pause_reason: st.pauseReason || null, detail: 'Re-stated after reconnecting to MIX. The wearer decides when to resume.' });
    }
    this.sync(true);
  }

  checkIn() {
    this.lastCheckin = this.now();
    this.publish(this.t.checkin, this.msg('checkin', {
      machine_id: this.profile.identity.machine_id, name: this.profile.identity.name,
      capabilities: this.profile.capabilities.map(c => c.id), software: this.profile.identity.software,
    }));
  }

  onDisconnected(reason = 'connection lost') {
    if (!this.connected) return;
    this.connected = false;
    this.closing = false;
    this.history.push({ dir: 'sys', m: { event: 'mix_disconnected', reason, at: this.iso() } });
    const ts = this.trainerState();
    if (this.task && (ts === TS.RUNNING || ts === TS.HAZARD_ACK)) {
      this.machine.pause('mix_link_lost');            // emits JOB_PAUSED → queued for later
    }
    // The session is not trusted across an outage: a fresh check-in is required.
    this.session = null; this.authNote = 'MIX link lost';
    this.sync();
  }

  expire(why) {
    if (!this.session) {
      // Never authorized in this connection (check-in refused): stay connected and visible as UNAVAILABLE.
      if (why === 'revoked') { this.authNote = 'MIX refused the check-in'; this.sync(true); }
      return;
    }
    this.session = null;
    this.authNote = why === 'revoked' ? 'MIX authorization revoked' : 'MIX authorization expired';
    const k = this.task, ts = this.trainerState();
    if (k && (ts === TS.RUNNING || ts === TS.HAZARD_ACK)) this.machine.pause('mix_auth_ended');
    if (k && (k.phase === 'awaiting_approval' || k.phase === 'awaiting_info' || (k.phase === 'offered' && ts === TS.READY))) {
      this.update(k, 'withdrawn', { reason: `${this.authNote}; task not started` });
      if (ts === TS.READY) this.machine.unload();
      this.task = null;
    }
    this.sync(true);
    if (this.hooks.disconnect) {
      this.closing = true;                             // no check-in or grant until we have reconnected
      this.hooks.disconnect(this.authNote);
    }
  }

  // ---------- timers ----------
  tick() {
    const now = this.now();
    if (this.session && now >= this.session.expiresAt) this.expire('expired');
    if (this.connected) {
      if (now - this.lastHeartbeat >= this.cfg.heartbeatMs) {
        this.lastHeartbeat = now;
        this.publish(this.t.heartbeat, this.msg('heartbeat', { state: this.state, token: this.session?.token || null }));
      }
      if (!this.closing && !this.authorized() && now - this.lastCheckin >= this.cfg.checkinRetryMs) this.checkIn();
    }
    const k = this.task;
    if (k) {
      if (k.phase === 'awaiting_approval' && now - k.since >= this.cfg.approvalTimeoutMs) {
        this.respond(k.request, D.REJECT, 'APPROVAL_TIMEOUT', 'No supervisor decision within 5 minutes.');
        this.task = null;
      } else if (k.phase === 'awaiting_info' && now - k.since >= this.cfg.infoTimeoutMs) {
        this.respond(k.request, D.REJECT, 'INFO_TIMEOUT', `The missing information (${k.missing.join(', ')}) did not arrive within 5 minutes.`);
        this.task = null;
      } else if (k.phase === 'offered' && this.trainerState() === TS.READY && now - k.since >= this.cfg.offerTimeoutMs) {
        k.declined = 'operator_no_response';
        this.machine.unload();                         // emits UNLOADED → reported as declined
      }
    }
    this.sync();
  }

  setBattery(level) { this.battery = level; this.sync(); }

  // Where the wearer is, from a station QR scan (v2.1). Published retained, and part of every status.
  setLocation(loc) {
    this.location = { station: loc.station, procedure_id: loc.procedure_id || null, source: loc.source || 'qr', at: this.iso() };
    this.publish(this.t.location, this.msg('location', this.location), { retain: true });
    this.sync(true);
  }

  // ---------- incoming MIX messages ----------
  onMessage(topic, m) {
    if (!m || typeof m !== 'object') return;
    this.history.push({ dir: 'in', topic, m });
    if (topic === this.t.session) return this.onSession(m);
    if (topic === this.t.tasks) return this.onTask(m);
    if (topic === this.t.control) return this.onControl(m);
    if (topic === this.t.approvalDecisions) return this.onApproval(m);
    if (topic === this.t.knowledgeRequests) return this.onKnowledgeRequest(m);
  }

  onSession(m) {
    if (m.agent_id && m.agent_id !== this.id) return;
    if (this.closing) return;
    if (m.message_type === 'session_grant' && isStr(m.token) && m.expires_at) {
      const exp = Date.parse(m.expires_at);
      if (!Number.isFinite(exp) || exp <= this.now()) return;
      this.session = { token: m.token, expiresAt: exp };
      this.authNote = 'authorized';
      this.sync(true);
    } else if (m.message_type === 'session_revoked') {
      this.expire('revoked');
    }
  }

  respond(task, decision, code, reason, extra = {}) {
    const m = this.msg('task_response', {
      task_id: task?.task_id ?? null, in_reply_to: task?.message_id ?? null,
      target_capability: task?.target_capability ?? null, decision, reason_code: code, reason, ...extra,
    });
    this.publish(this.t.taskResponses, m);
    return m;
  }

  update(k, event, extra = {}) {
    const m = this.msg('execution_update', { task_id: k.id, capability: k.request.target_capability, event, state: this.derive()[0], ...extra });
    if (this.connected) this.publish(this.t.taskUpdates, m);
    else { this.pendingReports.push({ topic: this.t.taskUpdates, m }); this.history.push({ dir: 'queued', topic: this.t.taskUpdates, m }); }
    return m;
  }

  context() {
    return {
      agentId: this.id, profile: this.profile, authorized: this.authorized(),
      busy: this.busyReason(), battery: this.battery, procedures: this.procedures, config: this.cfg,
    };
  }

  onTask(m) {
    // A task that answers our request for information replaces the held request.
    let merged = m;
    if (this.task?.phase === 'awaiting_info' && m.task_id === this.task.id) {
      merged = { ...this.task.request, ...m, parameters: { ...(this.task.request.parameters || {}), ...(m.parameters || {}) } };
      this.task = null;
    }
    if (this.task && m.task_id === this.task.id) {      // duplicate of a task we already hold
      this.respond(m, D.UNAVAILABLE, 'DUPLICATE', `Task ${m.task_id} is already being handled (${this.task.phase}).`);
      return;
    }
    const r = evaluateTask(merged, this.context());
    if (!r) return;                                      // addressed to another agent
    const extra = {};
    if (r.missing) extra.missing = r.missing;
    if (r.allowed) extra.allowed = r.allowed;
    if (r.supported) extra.supported = r.supported;

    if (r.decision === D.ACCEPT && r.plan.kind === 'knowledge') {
      this.respond(merged, D.ACCEPT, r.code, r.reason);
      this.sendKnowledge({ request_id: merged.task_id, topic: r.plan.topic, requested_by: merged.requested_by });
      return;
    }
    if (r.decision === D.REQUEST_INFO) {
      this.task = { id: merged.task_id, request: merged, phase: 'awaiting_info', missing: r.missing, since: this.now(), log: [] };
      this.respond(merged, r.decision, r.code, r.reason, extra);
      this.sync();
      return;
    }
    if (r.decision === D.REQUEST_APPROVAL) {
      const approvalId = `APR-${slug(merged.task_id)}-${this.seq + 1}`;
      this.task = { id: merged.task_id, request: merged, plan: r.plan, phase: 'awaiting_approval', approvalId, since: this.now(), log: [] };
      this.respond(merged, r.decision, r.code, r.reason, { approval_id: approvalId, approver_role: 'supervisor' });
      this.publish(this.t.approvalRequests, this.msg('approval_request', {
        approval_id: approvalId, task_id: merged.task_id, approver_role: 'supervisor', reason: r.reason,
        summary: r.plan.kind === 'procedure' ? `Train ${r.plan.trainee || 'the wearer'} on "${r.plan.title}" at ${r.plan.station}`
                                             : `Send ${r.plan.operator || 'the wearer'} to ${r.plan.station}: "${merged.parameters.instruction}"`,
        requested_by: merged.requested_by || null, expires_at: new Date(this.now() + this.cfg.approvalTimeoutMs).toISOString(),
      }));
      this.sync();
      return;
    }
    this.respond(merged, r.decision, r.code, r.reason, extra);
    if (r.decision === D.ACCEPT) this.execute({ id: merged.task_id, request: merged, plan: r.plan, approval: null, log: [] });
    else this.sync();
  }

  onApproval(m) {
    const k = this.task;
    if (m.message_type !== 'approval_decision' || !k || k.phase !== 'awaiting_approval') return;
    if (m.approval_id !== k.approvalId || m.task_id !== k.id) return;
    if (!isStr(m.decided_by) || m.approver_role !== 'supervisor') {
      this.update(k, 'approval_ignored', { reason: 'Approval must name the person and come from the supervisor role.' });
      return;
    }
    k.approval = { approval_id: k.approvalId, decision: m.decision, decided_by: m.decided_by.trim(), note: m.note || null, at: m.timestamp || this.iso() };
    if (m.decision === 'approved') {
      this.update(k, 'approved', { approval: k.approval });
      this.execute(k);
    } else {
      this.respond(k.request, D.REJECT, 'APPROVAL_DENIED', `Supervisor ${k.approval.decided_by} denied the task${m.note ? `: ${m.note}` : ''}.`, { approval: k.approval });
      this.task = null;
      this.sync();
    }
  }

  onControl(m) {
    const k = this.task;
    if (m.message_type !== 'cancel_task' || !k || m.task_id !== k.id) return;
    const ts = this.trainerState();
    if (k.phase !== 'offered') {                         // not yet on the glasses
      this.update(k, 'cancelled', { reason: m.reason || 'cancelled by MIX' });
      this.task = null; this.sync(); return;
    }
    if (ts === TS.READY) { k.declined = 'cancelled_by_mix'; this.machine.unload(); return; }
    // Already running: never yank the screen away mid-step. Pause and let the wearer stop.
    k.cancelRequested = m.reason || 'cancelled by MIX';
    if (ts === TS.RUNNING || ts === TS.HAZARD_ACK) this.machine.pause('mix_cancel');
    this.update(k, 'cancel_requested', { reason: k.cancelRequested });
    this.sync();
  }

  // ---------- execution ----------
  execute(k) {
    k.phase = 'preparing'; k.since = this.now();
    this.task = k;
    this.sync();
    if (!IDLE_TRAINER.has(this.trainerState())) {         // should not happen: evaluation checked
      this.update(k, 'failed', { reason: 'The glasses were not idle when the program was due to load.' });
      this.task = null; this.sync(); return;
    }
    if (this.trainerState() !== TS.IDLE) this.machine.unload();
    const proc = k.plan.kind === 'procedure' ? this.procedures[k.plan.procedure_id]?.procedure : k.plan.procedure;
    k.phase = 'offered'; k.since = this.now();
    const r = this.machine.load(proc);
    if (!r || !r.ok) {
      this.update(k, 'failed', { reason: `Program did not load: ${r?.message || r?.error || 'unknown error'}` });
      this.task = null; this.sync(); return;
    }
    this.update(k, 'ready', { program: proc.id, steps: proc.steps.length, approval: k.approval || undefined,
      detail: 'Program loaded and offered to the wearer. Waiting for the wearer to start.' });
    this.sync();
  }

  offer() {
    const k = this.task;
    if (!k || k.phase !== 'offered') return null;
    return {
      task_id: k.id, capability: k.request.target_capability, title: k.plan.title, station: k.plan.station,
      requested_by: k.request.requested_by || 'MIX', priority: k.request.priority || 'normal',
      approved_by: k.approval?.decided_by || null, cancel: k.cancelRequested || null,
    };
  }

  // Wearer declined on the glasses.
  decline() { const k = this.task; if (k && k.phase === 'offered') { k.declined = 'declined_by_operator'; this.machine.unload(); } }

  // Trainer events from the deterministic program.
  onTrainerEvent(ev) {
    const k = this.task;
    if (!k && (ev.type === 'UNLOADED' || ev.type === 'RESET' || ev.type === 'PROCEDURE_LOADED')) this.lastOutcome = null;
    if (k && k.phase === 'offered') {
      k.log.push(ev);
      const st = this.machine.status();
      switch (ev.type) {
        case 'JOB_STARTED': this.update(k, 'started', { detail: 'Wearer started the task on the glasses.', total_steps: st.totalSteps }); break;
        case 'STEP_CONFIRMED': this.update(k, 'progress', { step: ev.step, step_id: ev.stepId, total_steps: st.totalSteps,
          percent: Math.round((ev.step / st.totalSteps) * 100), step_duration_ms: ev.durationMs }); break;
        case 'HAZARD_ACKNOWLEDGED': this.update(k, 'hazard_acknowledged', { step: ev.step, step_id: ev.stepId }); break;
        case 'JOB_PAUSED': this.update(k, 'paused', { reason: ev.reason, step: ev.step }); break;
        case 'JOB_RESUMED': this.update(k, 'resumed', { after: ev.after, step: ev.step, detail: 'Resumed by the wearer.' }); break;
        case 'HELP_REQUESTED': this.update(k, 'help_requested', { step: ev.step, detail: 'Wearer asked for help. Supervisor needed.' }); break;
        case 'JOB_COMPLETE': this.finish(k, 'completed', { metrics: ev.metrics }); break;
        case 'JOB_ABORTED': this.finish(k, 'interrupted', { reason: k.cancelRequested ? `cancelled by MIX: ${k.cancelRequested}` : 'stopped by the wearer', at_step: ev.atStep, metrics: ev.metrics }); break;
        case 'FAULT': this.finish(k, 'failed', { reason: `${ev.code}: ${ev.message}` }); break;
        case 'UNLOADED': this.finish(k, 'declined', { reason: k.declined || 'declined_by_operator' }); break;
        default: break;
      }
    }
    this.sync();
  }

  finish(k, outcome, extra) {
    this.lastOutcome = { outcome, task_id: k.id };
    this.update(k, outcome, extra);
    this.record(k, outcome, extra);
    this.task = null;
  }

  // Knowledge capture: a run record with automatic observations, after every task.
  record(k, outcome, extra) {
    const m = extra.metrics || {};
    const obs = [];
    const types = k.log.map(e => e.type);
    if (m.helps) obs.push(`Help requested ${m.helps} time(s): review the step wording at ${k.log.filter(e => e.type === 'HELP_REQUESTED').map(e => `step ${e.step}`).join(', ')}.`);
    if (m.backs) obs.push(`Wearer went back ${m.backs} time(s): a step may be unclear or out of order.`);
    if (types.includes('JOB_PAUSED')) obs.push(`Paused ${k.log.filter(e => e.type === 'JOB_PAUSED').map(e => e.reason).join(', ')}.`);
    if (outcome === 'declined') obs.push(`Wearer did not start the task (${extra.reason}).`);
    if (outcome === 'completed' && !obs.length) obs.push('Completed with no backs, help requests or pauses.');
    const rec = this.msg('knowledge_record', {
      ko_type: 'run_record', task_id: k.id, capability: k.request.target_capability,
      program: k.plan.procedure_id || k.plan.procedure?.id || null, station: k.plan.station, outcome,
      requested_by: k.request.requested_by || null, approval: k.approval || null,
      metrics: extra.metrics ? { active_s: +(m.activeMs / 1000).toFixed(1), total_s: +(m.totalMs / 1000).toFixed(1), steps: m.stepsConfirmed, backs: m.backs, helps: m.helps, pauses: m.pauses } : null,
      observations: obs,
    });
    if (this.connected) this.publish(this.t.knowledgeRecords, rec);
    else this.pendingReports.push({ topic: this.t.knowledgeRecords, m: rec });
  }

  // ---------- knowledge ----------
  onKnowledgeRequest(m) {
    if (m.message_type !== 'knowledge_request') return;
    if (m.agent_id && m.agent_id !== this.id) return;
    this.sendKnowledge({ request_id: m.request_id || null, topic: m.topic || '', requested_by: m.requested_by || null });
  }

  sendKnowledge({ request_id, topic, requested_by }) {
    const q = String(topic || '').toLowerCase().trim();
    const hits = !q ? this.knowledge : this.knowledge.filter(k =>
      k.ko_id.toLowerCase() === q || [k.title, k.type, ...(k.keywords || [])].join(' ').toLowerCase().includes(q));
    this.publish(this.t.knowledgeResponses, this.msg('knowledge_response', {
      request_id, topic: topic || '', requested_by,
      results: hits.map(({ ko_id, title, type, version, updated, url, summary }) => ({ ko_id, title, type, version, updated, url, summary })),
      note: hits.length ? undefined : `No Knowledge Object matches "${topic}". Send an empty topic for the full index.`,
    }));
  }
}
