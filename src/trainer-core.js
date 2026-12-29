// IntelliGuide Trainer — deterministic state machine (no DOM, no network).
// Runs in the browser (glasses) and in Node (unit tests).
//
// States:  IDLE → READY → RUNNING ⇄ HAZARD_ACK → COMPLETE
//                     ↘ PAUSED ↙        any active → ABORTED
//          any → FAULT (bad procedure, load failure)

export const STATES = Object.freeze({
  IDLE: 'IDLE',             // no procedure loaded
  READY: 'READY',           // procedure loaded, waiting for START
  HAZARD_ACK: 'HAZARD_ACK', // current step has a hazard; wearer must acknowledge first
  RUNNING: 'RUNNING',       // current step shown; waiting for CONFIRM
  PAUSED: 'PAUSED',         // paused by wearer, help request, or display sleep
  COMPLETE: 'COMPLETE',     // all steps confirmed
  ABORTED: 'ABORTED',       // stopped by wearer before completion
  FAULT: 'FAULT',           // procedure invalid or could not be loaded
});

export const LIMITS = Object.freeze({
  maxSteps: 30,
  titleMax: 40,   // fits one line at display size
  textMax: 160,   // fits ~4 lines
  hazardMax: 120,
});

export function validateProcedure(p) {
  const errors = [];
  if (!p || typeof p !== 'object') return { ok: false, errors: ['Procedure is not an object'] };
  if (typeof p.id !== 'string' || !/^[a-z0-9-]{2,40}$/.test(p.id)) errors.push('id must be 2–40 chars: a-z, 0-9, -');
  if (typeof p.title !== 'string' || !p.title.trim()) errors.push('title is required');
  if (typeof p.station !== 'string' || !p.station.trim()) errors.push('station is required');
  if (!Array.isArray(p.steps) || p.steps.length === 0) errors.push('steps must be a non-empty array');
  else {
    if (p.steps.length > LIMITS.maxSteps) errors.push(`no more than ${LIMITS.maxSteps} steps`);
    const seen = new Set();
    p.steps.forEach((s, i) => {
      const at = `step ${i + 1}`;
      if (!s || typeof s !== 'object') { errors.push(`${at}: not an object`); return; }
      if (typeof s.id !== 'string' || !s.id) errors.push(`${at}: id is required`);
      else if (seen.has(s.id)) errors.push(`${at}: duplicate id "${s.id}"`);
      else seen.add(s.id);
      if (typeof s.title !== 'string' || !s.title.trim()) errors.push(`${at}: title is required`);
      else if (s.title.length > LIMITS.titleMax) errors.push(`${at}: title longer than ${LIMITS.titleMax}`);
      if (typeof s.text !== 'string' || !s.text.trim()) errors.push(`${at}: text is required`);
      else if (s.text.length > LIMITS.textMax) errors.push(`${at}: text longer than ${LIMITS.textMax}`);
      if (s.hazard != null && (typeof s.hazard !== 'string' || s.hazard.length > LIMITS.hazardMax))
        errors.push(`${at}: hazard must be text up to ${LIMITS.hazardMax} chars`);
    });
  }
  return { ok: errors.length === 0, errors };
}

const ACTIVE = new Set([STATES.RUNNING, STATES.HAZARD_ACK, STATES.PAUSED]);

export class Trainer {
  constructor({ now = () => Date.now(), onEvent = () => {} } = {}) {
    this.now = now;
    this.listeners = [onEvent];
    this._resetAll();
  }

  _resetAll() {
    this.state = STATES.IDLE;
    this.procedure = null;
    this.step = 0;
    this.pauseReason = null;
    this.resumeTo = null;
    this.fault = null;
    this._clearRun();
  }

  _clearRun() {
    this.run = null;
  }

  on(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter(f => f !== fn); }; }

  _emit(type, data = {}) {
    const ev = {
      type,
      ts: new Date(this.now()).toISOString(),
      state: this.state,
      procedureId: this.procedure ? this.procedure.id : null,
      step: this.procedure && ACTIVE.has(this.state) ? this.step + 1 : null,
      ...data,
    };
    for (const fn of this.listeners) { try { fn(ev); } catch (_) { /* listeners must not break the machine */ } }
    return ev;
  }

  _reject(command) {
    return { ok: false, error: 'INVALID_IN_STATE', command, state: this.state };
  }

  // ---------- commands ----------

  load(procedure) {
    if (ACTIVE.has(this.state)) return this._reject('load');
    const v = validateProcedure(procedure);
    if (!v.ok) return this.setFault('INVALID_PROCEDURE', v.errors.join('; '));
    this.procedure = procedure;
    this.step = 0;
    this.fault = null;
    this.pauseReason = null;
    this._clearRun();
    this.state = STATES.READY;
    this._emit('PROCEDURE_LOADED', { title: procedure.title, totalSteps: procedure.steps.length, version: procedure.version || null });
    return { ok: true };
  }

  start() {
    if (this.state !== STATES.READY) return this._reject('start');
    const t = this.now();
    this.run = { startedAt: t, activeMs: 0, lastActiveStart: t, stepStartedAt: t, stepDurations: [], backs: 0, helps: 0, pauses: 0, hazardsAcked: 0 };
    this.step = 0;
    this.state = STATES.RUNNING;
    this._emit('JOB_STARTED', { totalSteps: this.procedure.steps.length });
    this._enterStep();
    return { ok: true };
  }

  _enterStep() {
    const s = this.procedure.steps[this.step];
    this.run.stepStartedAt = this.now();
    if (s.hazard) {
      this.state = STATES.HAZARD_ACK;
      this._emit('HAZARD_SHOWN', { stepId: s.id, hazard: s.hazard });
    } else {
      this.state = STATES.RUNNING;
      this._emit('STEP_SHOWN', { stepId: s.id });
    }
  }

  // Pinch / "Done" button. In HAZARD_ACK it acknowledges; in RUNNING it completes the step.
  confirm() {
    if (this.state === STATES.HAZARD_ACK) {
      this.state = STATES.RUNNING;
      this.run.hazardsAcked++;
      this._emit('HAZARD_ACKNOWLEDGED', { stepId: this.currentStep().id });
      return { ok: true };
    }
    if (this.state !== STATES.RUNNING) return this._reject('confirm');
    const s = this.currentStep();
    const dur = this.now() - this.run.stepStartedAt;
    this.run.stepDurations[this.step] = (this.run.stepDurations[this.step] || 0) + dur;
    this._emit('STEP_CONFIRMED', { stepId: s.id, durationMs: dur });
    if (this.step < this.procedure.steps.length - 1) {
      this.step++;
      this._enterStep();
    } else {
      this._finishActive();
      this.state = STATES.COMPLETE;
      this._emit('JOB_COMPLETE', { metrics: this.metrics() });
    }
    return { ok: true };
  }

  back() {
    if (this.state !== STATES.RUNNING && this.state !== STATES.HAZARD_ACK) return this._reject('back');
    this.run.backs++;
    if (this.step === 0) {
      // Leaving the first step returns to READY; the run is discarded.
      this.state = STATES.READY;
      this._clearRun();
      this._emit('JOB_CANCELLED_AT_START');
      return { ok: true };
    }
    this.step--;
    this._emit('STEP_BACK', { toStep: this.step + 1 });
    this._enterStep(); // hazards must be acknowledged again
    return { ok: true };
  }

  pause(reason = 'operator') {
    if (this.state !== STATES.RUNNING && this.state !== STATES.HAZARD_ACK) return this._reject('pause');
    this._finishActive();
    this.resumeTo = this.state;
    this.pauseReason = reason;
    this.run.pauses++;
    this.state = STATES.PAUSED;
    this._emit('JOB_PAUSED', { reason });
    return { ok: true };
  }

  resume() {
    if (this.state !== STATES.PAUSED) return this._reject('resume');
    this.run.lastActiveStart = this.now();
    this.run.stepStartedAt = this.now();
    // Re-show the hazard after any pause so the wearer re-orients before acting.
    const s = this.currentStep();
    this.state = s.hazard ? STATES.HAZARD_ACK : STATES.RUNNING;
    const reason = this.pauseReason;
    this.pauseReason = null;
    this.resumeTo = null;
    this._emit('JOB_RESUMED', { after: reason });
    if (s.hazard) this._emit('HAZARD_SHOWN', { stepId: s.id, hazard: s.hazard });
    return { ok: true };
  }

  requestHelp() {
    if (this.state === STATES.PAUSED) {
      this.run.helps++;
      this.pauseReason = 'help';
      this._emit('HELP_REQUESTED');
      return { ok: true };
    }
    if (this.state !== STATES.RUNNING && this.state !== STATES.HAZARD_ACK) return this._reject('help');
    this.run.helps++;
    this._emit('HELP_REQUESTED');
    return this.pause('help');
  }

  abort() {
    if (!ACTIVE.has(this.state)) return this._reject('abort');
    if (this.state !== STATES.PAUSED) this._finishActive();
    const atStep = this.step + 1;
    this.state = STATES.ABORTED;
    this._emit('JOB_ABORTED', { atStep, metrics: this.metrics() });
    return { ok: true };
  }

  // Back to READY (same procedure) after COMPLETE / ABORTED, for another cycle.
  reset() {
    if (ACTIVE.has(this.state)) return this._reject('reset');
    if (this.procedure && this.state !== STATES.FAULT) {
      this.state = STATES.READY;
      this.step = 0;
      this._clearRun();
      this._emit('RESET');
    } else {
      this._resetAll();
      this._emit('RESET');
    }
    return { ok: true };
  }

  unload() {
    if (ACTIVE.has(this.state)) return this._reject('unload');
    this._resetAll();
    this._emit('UNLOADED');
    return { ok: true };
  }

  setFault(code, message) {
    if (this.run && (this.state === STATES.RUNNING || this.state === STATES.HAZARD_ACK)) this._finishActive();
    this.state = STATES.FAULT;
    this.fault = { code, message };
    this._emit('FAULT', { code, message });
    return { ok: false, error: code, message };
  }

  // ---------- queries ----------

  currentStep() { return this.procedure ? this.procedure.steps[this.step] : null; }

  _finishActive() {
    if (!this.run || this.run.lastActiveStart == null) return;
    this.run.activeMs += this.now() - this.run.lastActiveStart;
    this.run.lastActiveStart = null;
  }

  metrics() {
    if (!this.run) return null;
    const live = this.run.lastActiveStart != null ? this.now() - this.run.lastActiveStart : 0;
    return {
      totalMs: this.now() - this.run.startedAt,
      activeMs: this.run.activeMs + live,
      stepsConfirmed: this.run.stepDurations.filter(d => d != null).length,
      stepDurationsMs: this.run.stepDurations.slice(),
      backs: this.run.backs,
      helps: this.run.helps,
      pauses: this.run.pauses,
      hazardsAcked: this.run.hazardsAcked,
    };
  }

  status() {
    const s = this.currentStep();
    return {
      state: this.state,
      procedureId: this.procedure ? this.procedure.id : null,
      procedureTitle: this.procedure ? this.procedure.title : null,
      step: this.procedure ? this.step + 1 : null,
      totalSteps: this.procedure ? this.procedure.steps.length : null,
      stepId: s && ACTIVE.has(this.state) ? s.id : null,
      pauseReason: this.pauseReason,
      fault: this.fault,
      metrics: this.metrics(),
    };
  }
}
