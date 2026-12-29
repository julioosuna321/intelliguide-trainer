// Simulated MIX (Manufacturing Intelligence eXchange) — authorization, agent registry,
// Task Board and approvals. Used by the Task Board page (mix.html) and by the tests.
// MIX does not exist yet in IntelliMake; this simulator plays its role over a real MQTT broker.

import { topics } from './mix-topics.js';

export class MixSimulator {
  /**
   * @param {object} o
   * @param {string} o.ns
   * @param {function} o.publish (topic, message, { retain }) => void
   * @param {function} [o.now]
   * @param {number} [o.leaseSeconds] authorization lease length (renewed by each heartbeat)
   * @param {string[]} [o.authorizedAgents] agents allowed to check in (the "assigned credentials")
   * @param {function} [o.onChange]
   */
  constructor(o) {
    this.ns = o.ns;
    this.T = topics(o.ns, '+');
    this.publishRaw = o.publish;
    this.now = o.now || (() => Date.now());
    this.leaseSeconds = o.leaseSeconds || 120;
    this.authorized = new Set(o.authorizedAgents || ['agent-xr-glasses-01']);
    this.onChange = o.onChange || (() => {});
    this.agents = {};        // agent_id → { identity, capabilities, status, lease, lastSeen, revoked }
    this.tasks = {};         // task_id → { request, responses[], updates[], state }
    this.approvals = {};     // approval_id → { request, decision }
    this.knowledge = [];     // knowledge_response and knowledge_record messages
    this.log = [];           // every message seen: { at, topic, m, dir }
    this.seq = 0;
    this.online = true;      // false = simulated MIX outage (stops answering)
  }

  iso() { return new Date(this.now()).toISOString(); }
  id(prefix) { return `${prefix}-${String(++this.seq).padStart(3, '0')}`; }
  publish(topic, m, opts = {}) {
    this.publishRaw(topic, m, opts);        // our own messages come back through the broker and are logged there
    this.onChange();
  }
  agent(id) { return (this.agents[id] ||= { identity: null, capabilities: null, status: null, location: null, lease: null, lastSeen: null, revoked: false }); }

  // Feed every message from the broker here (subscription: <ns>/#).
  onMessage(topic, m) {
    if (!m || typeof m !== 'object') return;
    this.log.push({ at: this.iso(), topic, m });
    if (this.log.length > 1000) this.log.shift();
    const parts = topic.slice(this.ns.length + 1).split('/');
    if (parts[0] === 'agents' && parts[1]) {
      const a = this.agent(parts[1]);
      a.lastSeen = this.iso();
      if (parts[2] === 'identity') a.identity = m.identity || null;
      if (parts[2] === 'capabilities') a.capabilities = m;
      if (parts[2] === 'status') a.status = m;
      if (parts[2] === 'location') a.location = m;
      if (parts[2] === 'heartbeat' && this.online) this.renew(parts[1], m);
    }
    if (topic === this.T.checkin && this.online) this.checkin(m);
    if (topic === this.T.taskResponses && m.task_id) {
      const t = (this.tasks[m.task_id] ||= { request: null, responses: [], updates: [], state: 'posted' });
      t.responses.push(m); t.state = m.decision;
    }
    if (topic === this.T.taskUpdates && m.task_id) {
      const t = (this.tasks[m.task_id] ||= { request: null, responses: [], updates: [], state: 'posted' });
      t.updates.push(m); t.state = m.event;
    }
    if (topic === this.T.approvalRequests && m.approval_id) this.approvals[m.approval_id] = { request: m, decision: null };
    if (topic === this.T.knowledgeResponses || topic === this.T.knowledgeRecords) this.knowledge.push(m);
    this.onChange();
  }

  // ---------- authorization ----------
  checkin(m) {
    const id = m.agent_id;
    if (!id) return;
    const a = this.agent(id);
    if (!this.authorized.has(id) || a.revoked) {
      this.publish(topics(this.ns, id).session, { message_type: 'session_revoked', agent_id: id, reason: 'Agent is not authorized on MIX.', timestamp: this.iso() });
      return;
    }
    this.grant(id);
  }
  grant(id) {
    const a = this.agent(id);
    a.lease = { token: `tok-${id}-${this.seq + 1}`, expires_at: new Date(this.now() + this.leaseSeconds * 1000).toISOString() };
    this.publish(topics(this.ns, id).session, { message_type: 'session_grant', agent_id: id, token: a.lease.token, expires_at: a.lease.expires_at, lease_seconds: this.leaseSeconds, timestamp: this.iso() });
  }
  renew(id, hb) {
    const a = this.agent(id);
    if (a.revoked || !a.lease || hb.token !== a.lease.token) return; // must check in again
    a.lease.expires_at = new Date(this.now() + this.leaseSeconds * 1000).toISOString();
    this.publish(topics(this.ns, id).session, { message_type: 'session_grant', agent_id: id, token: a.lease.token, expires_at: a.lease.expires_at, lease_seconds: this.leaseSeconds, timestamp: this.iso() });
  }
  revoke(id, reason = 'Revoked by the MIX operator.') {
    const a = this.agent(id);
    a.revoked = true; a.lease = null;
    this.publish(topics(this.ns, id).session, { message_type: 'session_revoked', agent_id: id, reason, timestamp: this.iso() });
  }
  restore(id) { this.agent(id).revoked = false; }
  // Stop renewing without telling the agent: its lease runs out on its own.
  letExpire(id) { const a = this.agent(id); if (a.lease) a.lease.token = '__expired__'; }

  // ---------- Task Board ----------
  postTask(t) {
    const m = {
      message_type: 'task_request',
      task_id: t.task_id || this.id('TASK'),
      target_capability: t.target_capability,
      ...(t.target_agent ? { target_agent: t.target_agent } : {}),
      parameters: t.parameters || {},
      priority: t.priority || 'normal',
      requested_by: t.requested_by || 'operations_agent',
      timestamp: this.iso(),
    };
    this.tasks[m.task_id] = { request: m, responses: [], updates: [], state: 'posted' };
    this.publish(this.T.tasks, m);
    return m;
  }
  sendInfo(taskId, parameters) {
    const orig = this.tasks[taskId]?.request;
    const m = { ...(orig || { message_type: 'task_request', task_id: taskId }), parameters: { ...(orig?.parameters || {}), ...parameters }, timestamp: this.iso() };
    this.tasks[taskId].request = m;
    this.publish(this.T.tasks, m);
    return m;
  }
  cancel(taskId, agentId, reason = 'Cancelled by operations.') {
    this.publish(topics(this.ns, agentId).control, { message_type: 'cancel_task', task_id: taskId, reason, timestamp: this.iso() });
  }
  decide(approvalId, decision, decidedBy, note = '') {
    const a = this.approvals[approvalId];
    if (!a) return null;
    const m = { message_type: 'approval_decision', approval_id: approvalId, task_id: a.request.task_id, decision,
      approver_role: 'supervisor', decided_by: decidedBy, note: note || null, timestamp: this.iso() };
    a.decision = m;
    this.publish(topics(this.ns, a.request.agent_id).approvalDecisions, m);
    return m;
  }
  askKnowledge(agentId, topic = '') {
    const m = { message_type: 'knowledge_request', request_id: this.id('KQ'), agent_id: agentId, topic, requested_by: 'task_board', timestamp: this.iso() };
    this.publish(this.T.knowledgeRequests, m);
    return m;
  }
}

// Ready-made tasks: one per required test scenario.
export const SCENARIOS = [
  { key: 'valid', label: 'Valid desk training', task: { target_capability: 'train_operator', parameters: { procedure_id: 'g0-preuse', trainee: 'Newcomer A' } } },
  { key: 'missing', label: 'Missing information', task: { target_capability: 'train_operator', parameters: {} } },
  { key: 'outside', label: 'Outside capabilities', task: { target_capability: 'move_material', parameters: { destination: 'laser_engraver', quantity: 1 } } },
  { key: 'approval', label: 'Needs approval (S1 training)', task: { target_capability: 'train_operator', parameters: { procedure_id: 's1-xarm850', trainee: 'Newcomer A' } } },
  { key: 'expert', label: 'Expert task at S7', task: { target_capability: 'assign_operator_task', parameters: { station: 'S7', instruction: 'Box the finished business card, tape it shut and place it on the shipping shelf.' } } },
  { key: 'expert_s5', label: 'Expert task at S5 (approval)', task: { target_capability: 'assign_operator_task', parameters: { station: 'S5', instruction: 'Check the engraved card for defects and set rejects aside in the red tray.', hazard: 'Laser lid must stay closed while engraving.' } } },
  { key: 'unknown', label: 'Unknown program', task: { target_capability: 'train_operator', parameters: { procedure_id: 's9-robot-dance' } } },
  { key: 'emergency', label: 'Emergency stop request', task: { target_capability: 'train_operator', priority: 'emergency', parameters: { procedure_id: 'g0-preuse' } } },
];
