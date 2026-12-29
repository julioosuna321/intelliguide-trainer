// Browser glue between the GlassesAgent and an MQTT broker (MQTT over secure WebSocket).
// Needs vendor/mqtt.min.js loaded first (it defines window.mqtt).
import { agentSubscriptions, PUBLIC_BROKERS } from './mix-topics.js';

export function startMixLink({ agent, ns, broker, log = () => {} }) {
  const brokers = broker ? [broker] : PUBLIC_BROKERS.slice();
  let client = null, idx = 0, retryMs = 3000, timer = null, stopped = false, holdOff = 0;

  const publish = (topic, m, opts = {}) => {
    if (!client || !client.connected) throw new Error('not connected');
    client.publish(topic, JSON.stringify(m), { qos: 1, retain: !!opts.retain });
  };

  function connect() {
    if (stopped) return;
    if (!window.mqtt) { log('MQTT library missing'); return; }
    const url = brokers[idx % brokers.length];
    log(`connecting to ${url}`);
    if (client) { const old = client; client = null; try { old.end(true); } catch (_) {} }  // never keep two connections
    const will = { message_type: 'status', agent_id: agent.id, state: 'OFFLINE', reason: 'connection lost (last will)', timestamp: new Date().toISOString() };
    const c = client = window.mqtt.connect(url, {
      clientId: `${agent.id}-${Math.random().toString(16).slice(2, 8)}`,
      clean: true, keepalive: 10, connectTimeout: 8000, reconnectPeriod: 0, protocolVersion: 4,
      will: { topic: agent.t.status, payload: JSON.stringify(will), qos: 1, retain: true },
    });
    // Events from an old, replaced connection are ignored.
    c.on('connect', () => {
      if (c !== client) return void c.end(true);
      retryMs = 3000;
      log(`connected to ${url}`);
      c.subscribe(agentSubscriptions(ns, agent.id), { qos: 1 }, err => {
        if (c !== client) return;
        if (err) { log(`subscribe failed: ${err.message}`); c.end(true); return; }
        agent.onConnected();
      });
    });
    c.on('message', (topic, payload) => {
      if (c !== client) return;
      let m; try { m = JSON.parse(payload.toString()); } catch (_) { return; }
      agent.onMessage(topic, m);
    });
    c.on('error', e => log(`error: ${e.message}`));
    c.on('close', () => {
      if (c !== client) return;
      const was = agent.connected;
      agent.onDisconnected('connection closed');
      if (!was) idx++;                                  // never got in: try the next broker
      schedule();
    });
  }

  function schedule() {
    if (stopped || timer) return;
    const wait = Math.max(retryMs, holdOff); holdOff = 0;
    retryMs = Math.min(retryMs * 2, 30000);
    timer = setTimeout(() => { timer = null; connect(); }, wait);
  }

  // Called by the agent when its authorization ends: say OFFLINE ourselves, then close.
  function disconnect(reason) {
    if (!client) return;
    try {
      client.publish(agent.t.status, JSON.stringify({ message_type: 'status', agent_id: agent.id, state: 'OFFLINE', reason, timestamp: new Date().toISOString() }), { qos: 1, retain: true });
    } catch (_) {}
    holdOff = 30000;                                    // wait before checking in again
    const c = client;
    setTimeout(() => c.end(false), 300);
  }

  connect();
  return { publish, disconnect, stop() { stopped = true; client?.end(true); }, get url() { return brokers[idx % brokers.length]; } };
}
