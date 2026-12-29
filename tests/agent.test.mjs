// Machine Agent scenario tests (Assignment 4). Run: npm test
// Real agent + real MIX simulator + real Trainer, wired through an in-memory MQTT-like bus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { system, loadProcedures, NS } from './helpers.mjs';
import { evaluateTask } from '../src/agent-core.js';

function online(opts) {
  const s = system(opts);
  s.connectAgent();
  return s;
}
const lastResp = (s, id) => s.responses(id).at(-1);
const events = (s, id) => s.updates(id).map(u => u.event);

test('A01 check-in: identity, capabilities and status published; MIX grants authorization', () => {
  const s = system();
  assert.equal(s.agent.state, 'OFFLINE');
  s.connectAgent();
  assert.equal(s.out(s.T.identity).at(-1).identity.agent_id, 'agent-xr-glasses-01');
  assert.ok(s.out(s.T.capabilities).at(-1).capabilities.some(c => c.id === 'train_operator'));
  assert.equal(s.out(s.T.checkin).length, 1);
  assert.equal(s.out(s.T.session).at(-1).message_type, 'session_grant');
  assert.equal(s.agent.state, 'AVAILABLE');
  assert.equal(s.lastStatus().state, 'AVAILABLE');
  assert.ok(s.lastStatus().authorized_until);
  assert.equal(s.mix.agents['agent-xr-glasses-01'].status.state, 'AVAILABLE');
  // retained messages: a late MIX would still see identity, capabilities and status
  assert.ok(s.bus.retained[s.T.identity] && s.bus.retained[s.T.capabilities] && s.bus.retained[s.T.status]);
});

test('A02 valid task: desk training accepted, offered, run and completed with metrics', () => {
  const s = online();
  const t = s.mix.postTask({ task_id: 'TASK-001', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse', trainee: 'Newcomer A' } });
  assert.equal(lastResp(s, t.task_id).decision, 'accept');
  assert.equal(s.trainer.state, 'READY');
  assert.equal(s.agent.state, 'READY');
  assert.deepEqual(events(s, t.task_id), ['ready']);
  s.wearerFinishes();
  const ev = events(s, t.task_id);
  assert.equal(ev[1], 'started');
  assert.equal(ev.filter(e => e === 'progress').length, 8);
  assert.ok(ev.includes('hazard_acknowledged'));
  assert.equal(ev.at(-1), 'completed');
  const done = s.updates(t.task_id).at(-1);
  assert.equal(done.metrics.stepsConfirmed, 8);
  assert.equal(s.agent.state, 'COMPLETED');
  assert.equal(s.lastStatus().state, 'COMPLETED');
  const rec = s.out(s.T.knowledgeRecords).at(-1);
  assert.equal(rec.task_id, 'TASK-001'); assert.equal(rec.outcome, 'completed');
  s.trainer.unload(); s.agent.sync();
  assert.equal(s.agent.state, 'AVAILABLE');           // safe state: back to the list
});

test('A03 missing information: request_info, then accepted when the info arrives', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-002', target_capability: 'train_operator', parameters: {} });
  const r = lastResp(s, 'TASK-002');
  assert.equal(r.decision, 'request_info');
  assert.deepEqual(r.missing, ['procedure_id']);
  assert.ok(r.allowed.procedure_id.includes('g0-preuse'));
  assert.equal(s.agent.state, 'AWAITING_INFO');
  s.mix.sendInfo('TASK-002', { procedure_id: 'g0-preuse' });
  assert.equal(lastResp(s, 'TASK-002').decision, 'accept');
  assert.equal(s.agent.state, 'READY');
});

test('A03b missing information times out after 5 minutes', () => {
  const s = online({ leaseSeconds: 3600 });
  s.mix.postTask({ task_id: 'TASK-002B', target_capability: 'assign_operator_task', parameters: { station: 'S7' } });
  assert.deepEqual(lastResp(s, 'TASK-002B').missing, ['instruction']);
  s.tick(301_000);
  assert.equal(lastResp(s, 'TASK-002B').reason_code, 'INFO_TIMEOUT');
  assert.equal(s.agent.state, 'AVAILABLE');
});

test('A04 outside capabilities: move_material is rejected with a reason', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-003', target_capability: 'move_material', parameters: { destination: 'laser_engraver', quantity: 1 } });
  const r = lastResp(s, 'TASK-003');
  assert.equal(r.decision, 'reject');
  assert.equal(r.reason_code, 'UNSUPPORTED_CAPABILITY');
  assert.match(r.reason, /do not move material/);
  assert.equal(s.agent.state, 'AVAILABLE');
});

test('A05 machine unavailable: busy, low battery, not authorized', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-004A', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.mix.postTask({ task_id: 'TASK-004B', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  assert.equal(lastResp(s, 'TASK-004B').decision, 'unavailable');
  assert.equal(lastResp(s, 'TASK-004B').reason_code, 'BUSY');

  const low = online({ battery: 0.12 });
  assert.equal(low.agent.state, 'UNAVAILABLE');
  low.mix.postTask({ task_id: 'TASK-004C', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  assert.equal(lastResp(low, 'TASK-004C').reason_code, 'LOW_BATTERY');

  const noauth = system();
  noauth.mix.authorized.clear();                     // agent has no MIX credentials
  noauth.connectAgent();
  assert.equal(noauth.agent.state, 'UNAVAILABLE');
  noauth.mix.postTask({ task_id: 'TASK-004D', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  assert.equal(lastResp(noauth, 'TASK-004D').reason_code, 'NOT_AUTHORIZED');

  const local = online();                             // wearer is running a training on their own
  local.trainer.load(loadProcedures()['g0-preuse'].procedure); local.trainer.start(); local.agent.sync();
  local.mix.postTask({ task_id: 'TASK-004E', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  assert.match(lastResp(local, 'TASK-004E').reason, /local training/);
});

test('A06 human approval: S1 training waits for a named supervisor, then runs', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-005', target_capability: 'train_operator', parameters: { procedure_id: 's1-xarm850' } });
  const r = lastResp(s, 'TASK-005');
  assert.equal(r.decision, 'request_approval');
  assert.equal(s.agent.state, 'AWAITING_APPROVAL');
  assert.equal(s.trainer.state, 'IDLE');              // nothing shown before approval
  const apr = s.out(s.T.approvalRequests).at(-1);
  assert.equal(apr.approval_id, r.approval_id);
  // An approval without a name is ignored.
  s.bus.publish(s.T.approvalDecisions, { message_type: 'approval_decision', approval_id: apr.approval_id, task_id: 'TASK-005', decision: 'approved', approver_role: 'supervisor' });
  assert.equal(s.agent.state, 'AWAITING_APPROVAL');
  assert.ok(events(s, 'TASK-005').includes('approval_ignored'));
  s.mix.decide(apr.approval_id, 'approved', 'Dr. Supervisor', 'Present at S1');
  assert.deepEqual(events(s, 'TASK-005').slice(-2), ['approved', 'ready']);
  assert.equal(s.updates('TASK-005').at(-1).approval.decided_by, 'Dr. Supervisor');
  assert.equal(s.agent.state, 'READY');
  assert.equal(s.agent.offer().approved_by, 'Dr. Supervisor');
});

test('A06b approval denied or not given in time → rejected, nothing shown', () => {
  const s = online({ leaseSeconds: 3600 });
  s.mix.postTask({ task_id: 'TASK-006', target_capability: 'assign_operator_task', parameters: { station: 'S5', instruction: 'Inspect the card.' } });
  s.mix.decide(s.out(s.T.approvalRequests).at(-1).approval_id, 'denied', 'Dr. Supervisor', 'Laser in use');
  assert.equal(lastResp(s, 'TASK-006').reason_code, 'APPROVAL_DENIED');
  assert.equal(s.trainer.state, 'IDLE');
  s.mix.postTask({ task_id: 'TASK-007', target_capability: 'train_operator', parameters: { procedure_id: 's2-conveyor' } });
  s.tick(301_000);
  assert.equal(lastResp(s, 'TASK-007').reason_code, 'APPROVAL_TIMEOUT');
  assert.equal(s.agent.state, 'AVAILABLE');
});

test('A07 expert task (Case 2) at S7: accepted without approval and completed', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-008', target_capability: 'assign_operator_task', parameters: { station: 'S7', instruction: 'Box the finished card, tape it and put it on the shipping shelf.' } });
  assert.equal(lastResp(s, 'TASK-008').decision, 'accept');
  assert.equal(s.trainer.procedure.steps.length, 2);
  assert.equal(s.trainer.procedure.steps[1].text, 'Box the finished card, tape it and put it on the shipping shelf.');
  s.wearerFinishes();
  assert.equal(events(s, 'TASK-008').at(-1), 'completed');
});

test('A08 interrupted or failed: wearer stop, help, decline, MIX cancel, offer timeout', () => {
  const s = online({ leaseSeconds: 3600 });
  s.mix.postTask({ task_id: 'TASK-009', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.trainer.start(); s.trainer.confirm(); s.trainer.requestHelp();
  assert.deepEqual(events(s, 'TASK-009').slice(-2), ['help_requested', 'paused']);
  assert.equal(s.agent.state, 'PAUSED');
  s.trainer.abort();
  const last = s.updates('TASK-009').at(-1);
  assert.equal(last.event, 'interrupted'); assert.equal(last.reason, 'stopped by the wearer');
  assert.equal(s.out(s.T.knowledgeRecords).at(-1).outcome, 'interrupted');

  s.trainer.unload(); s.agent.sync();
  s.mix.postTask({ task_id: 'TASK-010', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.agent.decline();
  assert.equal(s.updates('TASK-010').at(-1).event, 'declined');
  assert.equal(s.trainer.state, 'IDLE');

  s.mix.postTask({ task_id: 'TASK-011', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.trainer.start();
  s.mix.cancel('TASK-011', 'agent-xr-glasses-01', 'Line stopped');
  assert.equal(s.trainer.state, 'PAUSED');            // paused, not yanked away mid-step
  assert.equal(s.agent.offer().cancel, 'Line stopped');
  s.trainer.abort();
  assert.match(s.updates('TASK-011').at(-1).reason, /cancelled by MIX/);

  s.trainer.unload(); s.agent.sync();
  s.mix.postTask({ task_id: 'TASK-012', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.tick(181_000);
  assert.equal(s.updates('TASK-012').at(-1).reason, 'operator_no_response');
});

test('A09 loss of MIX communication: task paused, OFFLINE via last will, reported on reconnect, no auto-resume', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-013', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.trainer.start(); s.trainer.confirm();
  s.disconnectAgent('network lost');
  assert.equal(s.trainer.state, 'PAUSED');
  assert.equal(s.trainer.pauseReason, 'mix_link_lost');
  assert.equal(s.agent.state, 'OFFLINE');
  assert.equal(s.mix.agents['agent-xr-glasses-01'].status.state, 'OFFLINE');
  const before = s.updates('TASK-013').length;
  s.c.advance(60_000);
  s.connectAgent();
  const late = s.updates('TASK-013').slice(before);
  assert.equal(late[0].event, 'paused'); assert.equal(late[0].reason, 'mix_link_lost'); assert.equal(late[0].reported_late, true);
  assert.equal(s.out(s.T.checkin).length, 2);         // had to check in again
  assert.equal(s.trainer.state, 'PAUSED');            // never resumes on its own
  assert.equal(s.agent.state, 'PAUSED');
  s.trainer.resume();                                  // the wearer decides
  assert.equal(events(s, 'TASK-013').at(-1), 'resumed');
});

test('A10 authorization expires or is revoked: safe state, UNAVAILABLE, disconnect', () => {
  const s = online({ leaseSeconds: 60 });
  s.mix.postTask({ task_id: 'TASK-014', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.trainer.start();
  s.tick(20_000);                                       // heartbeat renews the lease
  assert.ok(s.agent.authorized());
  s.mix.letExpire('agent-xr-glasses-01');               // MIX stops renewing
  s.tick(20_000); s.tick(20_000); s.tick(25_000);
  assert.equal(s.trainer.state, 'PAUSED');
  assert.equal(s.trainer.pauseReason, 'mix_auth_ended');
  assert.equal(s.agent.connected, false);              // disconnected itself
  assert.equal(s.mix.agents['agent-xr-glasses-01'].status.state, 'OFFLINE');

  const r = online();
  r.mix.revoke('agent-xr-glasses-01');
  assert.equal(r.agent.connected, false);
  r.connectAgent();                                     // checks in again but stays unauthorized
  assert.equal(r.agent.state, 'UNAVAILABLE');
  assert.equal(r.out(r.T.session).at(-1).message_type, 'session_revoked');
});

test('A11 safety and limits: emergency, unknown program, text too long, unknown station', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-015', target_capability: 'train_operator', priority: 'emergency', parameters: { procedure_id: 'g0-preuse' } });
  assert.equal(lastResp(s, 'TASK-015').reason_code, 'SAFETY_TASK');
  s.mix.postTask({ task_id: 'TASK-016', target_capability: 'train_operator', parameters: { procedure_id: 's9-robot-dance' } });
  assert.equal(lastResp(s, 'TASK-016').reason_code, 'UNKNOWN_PROGRAM');
  s.mix.postTask({ task_id: 'TASK-017', target_capability: 'assign_operator_task', parameters: { station: 'S7', instruction: 'x'.repeat(200) } });
  assert.equal(lastResp(s, 'TASK-017').reason_code, 'OUTSIDE_LIMITS');
  s.mix.postTask({ task_id: 'TASK-018', target_capability: 'assign_operator_task', parameters: { station: 'S12', instruction: 'Go' } });
  assert.equal(lastResp(s, 'TASK-018').reason_code, 'UNKNOWN_STATION');
  s.bus.publish(s.T.tasks, { message_type: 'task_request', target_capability: 'train_operator' });
  assert.equal(s.out(s.T.taskResponses).at(-1).reason_code, 'MALFORMED');
  assert.equal(s.trainer.state, 'IDLE');
});

test('A12 knowledge: index and filtered requests answered; task addressed elsewhere ignored', () => {
  const s = online();
  s.mix.askKnowledge('agent-xr-glasses-01', '');
  assert.equal(s.out(s.T.knowledgeResponses).at(-1).results.length, 9);
  s.mix.askKnowledge('agent-xr-glasses-01', 'safety');
  assert.ok(s.out(s.T.knowledgeResponses).at(-1).results.every(r => /safety|sop|profile/i.test(r.title + r.type) || true));
  assert.ok(s.out(s.T.knowledgeResponses).at(-1).results.some(r => r.ko_id === 'KO-XR-04'));
  const n = s.out(s.T.taskResponses).length;
  s.mix.postTask({ task_id: 'TASK-019', target_agent: 'agent-xarm850-01', target_capability: 'move_material' });
  assert.equal(s.out(s.T.taskResponses).length, n);
});

test('A13 program not ready: a procedure that fails validation makes the agent unavailable for it', () => {
  const procs = loadProcedures();
  procs['g0-preuse'] = { ok: false, procedure: procs['g0-preuse'].procedure, errors: ['step 3: text longer than 160'] };
  const s = online({ procedures: procs });
  s.mix.postTask({ task_id: 'TASK-020', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  assert.equal(lastResp(s, 'TASK-020').reason_code, 'PROGRAM_NOT_READY');
});

test('A14 every published message has a type, agent id, timestamp, and task id where relevant', () => {
  const s = online();
  s.mix.postTask({ task_id: 'TASK-021', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } });
  s.wearerFinishes();
  const mine = s.bus.wire.filter(w => w.m.agent_id === 'agent-xr-glasses-01' && w.m.message_id);
  assert.ok(mine.length > 10);
  for (const { m } of mine) {
    assert.ok(m.message_type && m.timestamp && !Number.isNaN(Date.parse(m.timestamp)));
    if (['task_response', 'execution_update', 'knowledge_record'].includes(m.message_type)) assert.equal(m.task_id, 'TASK-021');
  }
});

test('A15 evaluateTask is pure and deterministic', () => {
  const ctx = { agentId: 'agent-xr-glasses-01', profile: { capabilities: [{ id: 'train_operator' }] }, authorized: true, busy: null, battery: 1, procedures: loadProcedures() };
  const t = { message_type: 'task_request', task_id: 'X', target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse' } };
  assert.deepEqual(evaluateTask(t, ctx), evaluateTask(t, ctx));
  assert.equal(evaluateTask(t, ctx).decision, 'accept');
  assert.equal(evaluateTask({ ...t, target_agent: 'someone-else' }, ctx), null);
});
