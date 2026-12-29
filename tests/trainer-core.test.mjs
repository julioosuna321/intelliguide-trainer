// Run: npm test   (or: node --test tests/*.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Trainer, STATES, validateProcedure } from '../src/trainer-core.js';

// Fake clock so timing tests are deterministic.
function clock() { let t = 1_000_000; return { now: () => t, tick: ms => { t += ms; } }; }

const P = {
  id: 'demo', title: 'Demo', station: 'Desk', version: '1',
  steps: [
    { id: 'a', title: 'One', text: 'First step' },
    { id: 'b', title: 'Two', text: 'Second step', hazard: 'Careful' },
    { id: 'c', title: 'Three', text: 'Third step' },
  ],
};

function make() {
  const c = clock(), events = [];
  const t = new Trainer({ now: c.now, onEvent: e => events.push(e) });
  return { t, c, events, types: () => events.map(e => e.type) };
}

test('T01 starts IDLE and rejects commands before a procedure is loaded', () => {
  const { t } = make();
  assert.equal(t.state, STATES.IDLE);
  for (const cmd of ['start', 'confirm', 'back', 'pause', 'resume', 'abort']) {
    const r = cmd === 'confirm' ? t.confirm() : t[cmd]();
    assert.equal(r.ok, false, cmd);
    assert.equal(r.error, 'INVALID_IN_STATE');
  }
  assert.equal(t.state, STATES.IDLE);
});

test('T02 load → READY, start → first step RUNNING', () => {
  const { t, types } = make();
  assert.equal(t.load(P).ok, true);
  assert.equal(t.state, STATES.READY);
  t.start();
  assert.equal(t.state, STATES.RUNNING);
  assert.equal(t.status().step, 1);
  assert.deepEqual(types(), ['PROCEDURE_LOADED', 'JOB_STARTED', 'STEP_SHOWN']);
});

test('T03 hazard step requires acknowledgement before it can be confirmed', () => {
  const { t } = make();
  t.load(P); t.start(); t.confirm();
  assert.equal(t.state, STATES.HAZARD_ACK);
  assert.equal(t.status().step, 2);
  t.confirm(); // acknowledge
  assert.equal(t.state, STATES.RUNNING);
  assert.equal(t.status().step, 2, 'acknowledging does not advance');
  t.confirm();
  assert.equal(t.status().step, 3);
});

test('T04 full run completes with all steps confirmed and JOB_COMPLETE emitted once', () => {
  const { t, c, events } = make();
  t.load(P); t.start();
  c.tick(2000); t.confirm();
  c.tick(500); t.confirm(); c.tick(1500); t.confirm();
  c.tick(1000); t.confirm();
  assert.equal(t.state, STATES.COMPLETE);
  const done = events.filter(e => e.type === 'JOB_COMPLETE');
  assert.equal(done.length, 1);
  assert.equal(done[0].metrics.stepsConfirmed, 3);
  assert.equal(done[0].metrics.activeMs, 5000);
  assert.equal(done[0].metrics.hazardsAcked, 1);
});

test('T05 back returns to previous step; back on step 1 returns to READY', () => {
  const { t } = make();
  t.load(P); t.start(); t.confirm(); t.confirm(); t.confirm(); // on step 3
  t.back();
  assert.equal(t.status().step, 2);
  assert.equal(t.state, STATES.HAZARD_ACK, 'hazard shown again after going back');
  t.back();
  assert.equal(t.status().step, 1);
  t.back();
  assert.equal(t.state, STATES.READY);
});

test('T06 pause stops the active timer; resume restarts it', () => {
  const { t, c } = make();
  t.load(P); t.start();
  c.tick(1000); t.pause();
  assert.equal(t.state, STATES.PAUSED);
  c.tick(60_000); // paused time must not count
  t.resume();
  c.tick(1000);
  assert.equal(t.metrics().activeMs, 2000);
  assert.ok(t.metrics().totalMs >= 62_000);
});

test('T07 confirm is rejected while PAUSED (no accidental progress)', () => {
  const { t } = make();
  t.load(P); t.start(); t.pause();
  assert.equal(t.confirm().ok, false);
  assert.equal(t.status().step, 1);
});

test('T08 resume on a hazard step shows the hazard again', () => {
  const { t } = make();
  t.load(P); t.start(); t.confirm(); t.confirm(); // step 2 acknowledged, RUNNING
  t.pause(); t.resume();
  assert.equal(t.state, STATES.HAZARD_ACK);
});

test('T09 help request pauses with reason "help" and is counted', () => {
  const { t, types } = make();
  t.load(P); t.start(); t.requestHelp();
  assert.equal(t.state, STATES.PAUSED);
  assert.equal(t.status().pauseReason, 'help');
  assert.equal(t.metrics().helps, 1);
  assert.ok(types().includes('HELP_REQUESTED'));
});

test('T10 abort from RUNNING or PAUSED ends the run; reset gives READY for another cycle', () => {
  const { t } = make();
  t.load(P); t.start(); t.confirm(); t.abort();
  assert.equal(t.state, STATES.ABORTED);
  t.reset();
  assert.equal(t.state, STATES.READY);
  t.start(); t.pause(); t.abort();
  assert.equal(t.state, STATES.ABORTED);
});

test('T11 cannot load another procedure in the middle of a run', () => {
  const { t } = make();
  t.load(P); t.start();
  assert.equal(t.load({ ...P, id: 'other' }).ok, false);
  assert.equal(t.status().procedureId, 'demo');
});

test('T12 invalid procedures go to FAULT with readable errors', () => {
  const { t } = make();
  const bad = { id: 'Bad Id!', title: '', station: 'x', steps: [{ id: 'a', title: 'x'.repeat(41), text: '' }, { id: 'a', title: 'ok', text: 'ok' }] };
  const r = t.load(bad);
  assert.equal(r.ok, false);
  assert.equal(t.state, STATES.FAULT);
  assert.match(t.fault.message, /id must be/);
  assert.match(t.fault.message, /title longer than 40/);
  assert.match(t.fault.message, /duplicate id/);
});

test('T13 repeated cycles produce identical event sequences (repeatability)', () => {
  const seqs = [];
  for (let i = 0; i < 5; i++) {
    const { t, types } = make();
    t.load(P); t.start(); t.confirm(); t.confirm(); t.confirm(); t.confirm();
    seqs.push(types().join(','));
  }
  assert.equal(new Set(seqs).size, 1);
});

test('T14 a throwing listener does not break the state machine', () => {
  const { t } = make();
  t.on(() => { throw new Error('bad listener'); });
  t.load(P); t.start(); t.confirm();
  assert.equal(t.status().step, 2);
});

test('T15 every shipped procedure file is valid and the index matches the files', () => {
  const dir = new URL('../procedures/', import.meta.url);
  const index = JSON.parse(readFileSync(new URL('index.json', dir))).procedures;
  const files = readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'index.json');
  assert.equal(index.length, files.length);
  for (const f of files) {
    const p = JSON.parse(readFileSync(new URL(f, dir)));
    const v = validateProcedure(p);
    assert.ok(v.ok, `${f}: ${v.errors.join('; ')}`);
    assert.equal(`${p.id}.json`, f);
    assert.ok(index.some(i => i.id === p.id), `${p.id} missing from index`);
  }
});
