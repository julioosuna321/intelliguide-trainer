// Test harness: an in-memory MQTT-like bus, a fake clock, and a wired-up agent + MIX + trainer.
import { readFileSync } from 'node:fs';
import { Trainer, validateProcedure } from '../src/trainer-core.js';
import { GlassesAgent } from '../src/agent-core.js';
import { MixSimulator } from '../src/mix-sim.js';
import { topics, agentSubscriptions } from '../src/mix-topics.js';

export const NS = 'test/intellimake/p1';
export const profile = JSON.parse(readFileSync(new URL('../agent/profile.json', import.meta.url)));
export const knowledge = JSON.parse(readFileSync(new URL('../knowledge/index.json', import.meta.url))).objects;

export function loadProcedures() {
  const idx = JSON.parse(readFileSync(new URL('../procedures/index.json', import.meta.url))).procedures;
  const out = {};
  for (const { id } of idx) {
    const p = JSON.parse(readFileSync(new URL(`../procedures/${id}.json`, import.meta.url)));
    const v = validateProcedure(p);
    out[id] = { ok: v.ok, procedure: p, errors: v.errors };
  }
  return out;
}

export function match(filter, topic) {
  const f = filter.split('/'), t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

export class Bus {
  constructor() { this.subs = []; this.retained = {}; this.wire = []; this.down = false; }
  subscribe(filter, client, fn) {
    this.subs.push({ filter, client, fn });
    for (const [topic, m] of Object.entries(this.retained)) if (match(filter, topic)) fn(topic, structuredClone(m));
  }
  unsubscribeAll(client) { this.subs = this.subs.filter(s => s.client !== client); }
  publish(topic, m, opts = {}) {
    if (this.down) throw new Error('broker down');
    this.wire.push({ topic, m });
    if (opts.retain) this.retained[topic] = m;
    for (const s of this.subs.slice()) if (match(s.filter, topic)) s.fn(topic, structuredClone(m));
  }
}

export function clock(start = Date.parse('2026-12-10T15:00:00Z')) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

// Build the whole system. Returns handles used by the scenario tests.
export function system({ leaseSeconds = 120, battery = 0.9, procedures = loadProcedures() } = {}) {
  const c = clock(), bus = new Bus();
  const trainer = new Trainer({ now: c.now });
  const T = topics(NS, profile.identity.agent_id);
  const machine = {
    state: () => trainer.state, load: p => trainer.load(p), unload: () => trainer.unload(),
    pause: r => trainer.pause(r), status: () => trainer.status(),
  };
  let agentOnline = false;
  const agent = new GlassesAgent({
    profile, topics: T, machine, now: c.now, procedures, knowledge,
    publish: (topic, m, o) => bus.publish(topic, m, o),
    hooks: { disconnect: () => disconnectAgent('authorization ended') },
  });
  trainer.on(ev => agent.onTrainerEvent(ev));

  function connectAgent() {
    agentOnline = true;
    for (const f of agentSubscriptions(NS, agent.id)) bus.subscribe(f, 'agent', (tp, m) => agent.onMessage(tp, m));
    agent.onConnected();
  }
  function disconnectAgent(reason = 'connection lost') {
    if (!agentOnline) return;
    agentOnline = false;
    bus.unsubscribeAll('agent');
    // Last will: the broker publishes OFFLINE for us.
    bus.publish(T.status, { message_type: 'status', agent_id: agent.id, state: 'OFFLINE', reason: 'last will', timestamp: new Date(c.now()).toISOString() }, { retain: true });
    agent.onDisconnected(reason);
  }

  const mix = new MixSimulator({ ns: NS, now: c.now, leaseSeconds, publish: (tp, m, o) => bus.publish(tp, m, o) });
  bus.subscribe(`${NS}/#`, 'mix', (tp, m) => mix.onMessage(tp, m));

  agent.setBattery(battery);
  const out = (filter) => bus.wire.filter(w => match(filter, w.topic)).map(w => w.m);
  const responses = id => out(T.taskResponses).filter(m => m.task_id === id);
  const updates = id => out(T.taskUpdates).filter(m => m.task_id === id);
  const lastStatus = () => out(T.status).at(-1);
  const tick = (ms = 0) => { c.advance(ms); agent.tick(); };
  // Wearer works through the program on the glasses.
  function wearerFinishes() {
    trainer.start();
    let guard = 0;
    while (trainer.state !== 'COMPLETE' && guard++ < 100) { c.advance(4000); trainer.confirm(); }
  }
  return { c, bus, trainer, agent, mix, T, connectAgent, disconnectAgent, out, responses, updates, lastStatus, tick, wearerFinishes };
}
