// MIX topic map for the simulated Manufacturing Intelligence eXchange.
// Shared by the glasses agent, the Task Board (MIX simulator) and the tests.
//
// <ns> is the namespace (default "intellimake/ie6000/p1"). On a shared public broker it keeps
// our messages apart from everyone else's; a real MIX would assign it with the credentials.

export const DEFAULT_NS = 'intellimake/ie6000/p1';

export function topics(ns = DEFAULT_NS, agentId = '+') {
  const a = `${ns}/agents/${agentId}`;
  return {
    // agent → MIX
    checkin:          `${ns}/mix/checkin`,                // check in, ask for an authorization lease
    heartbeat:        `${a}/heartbeat`,                    // every 20 s, renews the lease
    identity:         `${a}/identity`,                     // retained: digital identity
    capabilities:     `${a}/capabilities`,                 // retained: capability description
    status:           `${a}/status`,                       // retained: current state (last will = OFFLINE)
    location:         `${a}/location`,                     // retained: last station the wearer scanned (v2.1)
    taskResponses:    `${ns}/taskboard/responses`,         // accept / reject / request_info / request_approval / unavailable
    taskUpdates:      `${ns}/taskboard/updates`,           // execution updates (progress, completed, interrupted, failed)
    approvalRequests: `${ns}/approvals/requests`,          // agent asks a human to approve
    knowledgeResponses: `${ns}/knowledge/responses`,       // Knowledge Objects returned on request
    knowledgeRecords: `${ns}/knowledge/records`,           // run results and lessons captured after each task

    // MIX → agent
    session:          `${ns}/mix/session/${agentId}`,      // session_grant / session_revoked
    tasks:            `${ns}/taskboard/tasks`,             // task_request (all agents listen)
    control:          `${a}/control`,                      // cancel_task
    approvalDecisions:`${ns}/approvals/decisions/${agentId}`, // approval_decision
    knowledgeRequests:`${ns}/knowledge/requests`,          // knowledge_request

    // everything (for the Task Board log)
    all:              `${ns}/#`,
  };
}

// Topics the glasses agent subscribes to.
export function agentSubscriptions(ns, agentId) {
  const t = topics(ns, agentId);
  return [t.session, t.tasks, t.control, t.approvalDecisions, t.knowledgeRequests];
}

export const PUBLIC_BROKERS = [
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
];
