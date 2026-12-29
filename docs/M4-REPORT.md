# Assignment 4 – Agentify the Machine
## IntelliGuide Glasses Agent (Meta Ray-Ban Display + Meta Neural Band)

**Machine:** Meta Ray-Ban Display glasses + Meta Neural Band: the human-interface layer of the IntelliMake Phase 1 Factory
**Agent:** `agent-xr-glasses-01` (machine `ig-xr-01`), built into the IntelliGuide Trainer Web App v2.0
**MIX:** IntelliMake's Manufacturing Intelligence eXchange does not exist yet, so it is **simulated**: a real MQTT broker plus a Task Board page (`mix.html`) that plays MIX's role (authorization, Task Board, approvals, knowledge). The brief allows a digital simulation subject to instructor approval.
**Status:** 35/35 automated tests and 12/12 end-to-end scenarios pass (2026-12-10). On-device run with the real glasses: ⏳ during the demo.

---

## 1. Requirements and use cases

**What the agent is for.** The glasses don't make parts. They are how the factory talks to the person doing the work. The agent gives that role a governed identity on MIX: tasks for people arrive through MIX, the agent decides whether it can take them, shows approved instructions on the glasses, and reports what the person did.

| Use case | Who wears the glasses | What happens | Capability |
|---|---|---|---|
| **Case 1 · Newcomer training** | A new student, with a supervisor present | MIX asks for a training run on a station procedure; the glasses guide the student step by step and report progress and the result | `train_operator` |
| **Case 2 · Expert tasking** | An experienced operator | IntelliMake assigns a task along the line ("box and tape the finished card at S7"); the glasses show it, the operator confirms when it's done | `assign_operator_task` |
| **Knowledge** | Any agent or person | Ask the glasses agent for its SOP, programs, checklist, message definitions, test results, faults or lessons | `provide_knowledge` |

**Requirements**
- R1. Check in with MIX, publish identity, capabilities and availability, and keep them current.
- R2. Evaluate every task against capabilities, required information, availability, program readiness, limits and approval rules, and answer with one of five decisions and a reason.
- R3. Run only approved deterministic programs: the 7 procedure files, or a fixed 2-step template that shows the task text exactly as given.
- R4. Require a named supervisor's approval for any work at a machine station; the wearer always chooses to start.
- R5. Report progress, completion, interruption and failure with timestamps and task IDs.
- R6. Go to a safe state when the MIX link or authorization is lost; never resume on its own.
- R7. Capture results as knowledge after every task and answer knowledge requests.
- R8. Never command a machine, act as a safety device, or show AI-generated instructions.

## 2. System architecture

```mermaid
flowchart LR
  subgraph MIX["MIX (simulated)"]
    TB["Task Board page<br/>mix.html<br/>· authorization leases<br/>· tasks · approvals<br/>· knowledge · message log"]
  end
  BR[("MQTT broker<br/>secure WebSocket")]
  subgraph G["Glasses (Meta Ray-Ban Display Web App)"]
    LINK["mix-link.js<br/>MQTT client, last will,<br/>reconnect"]
    AG["agent-core.js<br/>Glasses Agent<br/>evaluate · states · safety"]
    TR["trainer-core.js<br/>approved deterministic program"]
    UI["app.js<br/>600×600 screens"]
  end
  W(["Wearer + Neural Band"])
  SUP(["Supervisor"])
  TB <--> BR <--> LINK <--> AG <--> TR <--> UI <--> W
  SUP --> TB
```

- The **agent runs inside the glasses Web App**, so there is nothing to install. When the app closes, the broker publishes the agent's **last will**: `OFFLINE`.
- **Broker:** HiveMQ's public broker, `wss://broker.hivemq.com:8884/mqtt`, with EMQX as fallback, under a unique namespace. For offline tests: `tools/local-broker.cjs` (`ws://localhost:9001`).
- **The program stays deterministic.** The agent decides *whether* and *which* approved program runs. The Trainer state machine from M3 runs it, unchanged.

## 3. Machine identity and capability profile
Machine-readable in **`agent/profile.json`** (Knowledge Object KO-XR-01), published retained on `<ns>/agents/agent-xr-glasses-01/identity` and `/capabilities`.

| Field | Value |
|---|---|
| Agent / machine ID | `agent-xr-glasses-01` / `ig-xr-01` |
| Name, type | IntelliGuide XR Smart Glasses · human-interface wearable |
| Manufacturer, model | Meta (with EssilorLuxottica / Ray-Ban) · Meta Ray-Ban Display + Meta Neural Band |
| Location | IntelliMake Phase 1 Factory (IE 6000 lab); home at the glasses station; mobile, so it serves any station S1–S7 |
| Role | Human layer: training (Case 1) and task assignment (Case 2); reports the operator's progress |
| Interfaces | MIX over MQTT/WSS · glasses display (Web App) · Neural Band gestures · touchpad · station QR codes (v2.1) · JS API `window.IntelliGuide` |
| Authorized | Systems: MIX, operations agent, Task Board · approvers: supervisor · operators: the wearer |
| Availability | Published live on `/status` (11 states, section 4) |

| Capability | Required inputs | Output | Limits | Approval | Cycle time |
|---|---|---|---|---|---|
| `train_operator` | `procedure_id` (one of 7); optional `trainee` | Run record: steps, active time, backs, help, pauses | ≤30 steps, text ≤160, hazard ≤120, ≤30 min, battery ≥20 % | Desk: automatic. Machine stations: supervisor | g0: 37 s mean on device (M3); others: `estMinutes` |
| `assign_operator_task` | `station` (S1–S7, Desk), `instruction` (≤160); optional `hazard` (≤120), `operator` | Acknowledgement + done confirmation with time | same display limits, battery ≥20 % | S7, Desk: automatic. Machine stations: supervisor | Per task |
| `provide_knowledge` | optional `topic` | Matching Knowledge Objects with links | none | automatic | immediate |

**Not capable of:** moving material, starting or stopping any machine, acting as an e-stop, taking photos from a Web App.
**Unavailable when:** no MIX authorization · app closed or offline · another task or a local training in progress · waiting on an approval · battery <20 % · program faulted.

## 4. Agent state model

| State | Meaning | Entered when | Leaves to |
|---|---|---|---|
| `OFFLINE` | Not connected (MIX sees it via last will) | app closed, network lost, authorization ended | `UNAVAILABLE`/`AVAILABLE` on reconnect + check-in |
| `UNAVAILABLE` | Connected but can't take tasks | no/expired/revoked authorization, battery low | `AVAILABLE` when authorized |
| `AVAILABLE` | Authorized, idle | session granted, task finished, wearer back on the list | any task state |
| `AWAITING_INFO` | Asked the requester for missing parameters | `request_info` | `PREPARING` when info arrives; `AVAILABLE` after 5 min (rejected) |
| `AWAITING_APPROVAL` | Asked a supervisor | `request_approval` | `PREPARING` if approved; `AVAILABLE` if denied or after 5 min |
| `PREPARING` | Loading and validating the program | `accept` or approval | `READY`; `AVAILABLE` if load fails |
| `READY` | Offered to the wearer (Start / Decline) | program loaded | `RUNNING` (Start); `AVAILABLE` (Decline, 3 min no response, cancelled) |
| `RUNNING` | Wearer working through the steps | Start, Resume | `PAUSED`, `COMPLETED`, `AVAILABLE` (stopped) |
| `PAUSED` | Paused: wearer, help, MIX link lost, authorization ended, cancel | pause events | `RUNNING` (wearer resumes) or stopped |
| `COMPLETED` | Task done and reported | last step confirmed | `AVAILABLE` when the wearer goes home or takes a new task |
| `FAULTED` | Program invalid or failed to load | load/validation error | `AVAILABLE` after Back to list |

```mermaid
stateDiagram-v2
  [*] --> OFFLINE
  OFFLINE --> UNAVAILABLE: connected, not yet authorized
  UNAVAILABLE --> AVAILABLE: session_grant
  AVAILABLE --> AWAITING_INFO: request_info
  AVAILABLE --> AWAITING_APPROVAL: request_approval
  AVAILABLE --> PREPARING: accept
  AWAITING_INFO --> PREPARING: info received
  AWAITING_APPROVAL --> PREPARING: supervisor approves
  AWAITING_APPROVAL --> AVAILABLE: denied / timeout
  PREPARING --> READY: program loaded
  READY --> RUNNING: wearer Start
  READY --> AVAILABLE: Decline / no response / cancel
  RUNNING --> PAUSED: pause · help · link lost · auth ended · cancel
  PAUSED --> RUNNING: wearer Resume (never automatic)
  RUNNING --> COMPLETED: last step
  RUNNING --> AVAILABLE: stopped (interrupted)
  COMPLETED --> AVAILABLE
  AVAILABLE --> OFFLINE: link lost / auth ended
```

## 5. MIX topics and messages
Full definitions with a real example of every message: **`knowledge/message-definitions.json`** (KO-XR-05). Transport: MQTT over secure WebSocket, QoS 1, JSON. `<ns>` = `intellimake/ie6000/p1`.

| Topic | Direction | Messages |
|---|---|---|
| `<ns>/mix/checkin` | agent → MIX | `checkin` |
| `<ns>/mix/session/<agent>` | MIX → agent | `session_grant` (token, expires_at) · `session_revoked` |
| `<ns>/agents/<agent>/identity` · `/capabilities` · `/status` (retained) | agent → MIX | `identity` · `capabilities` · `status` (last will = `OFFLINE`) |
| `<ns>/agents/<agent>/heartbeat` | agent → MIX | `heartbeat` every 20 s (renews the lease) |
| `<ns>/agents/<agent>/location` (retained) | agent → MIX | `location`: the station the wearer last scanned (v2.1); also in every `status` |
| `<ns>/taskboard/tasks` | MIX → agents | `task_request` (also carries missing info) |
| `<ns>/taskboard/responses` | agent → MIX | `task_response`: `accept` · `reject` · `request_info` · `request_approval` · `unavailable`, with `reason_code` and `reason` |
| `<ns>/taskboard/updates` | agent → MIX | `execution_update`: ready, started, progress, hazard_acknowledged, paused, resumed, help_requested, completed, interrupted, declined, failed, resync |
| `<ns>/agents/<agent>/control` | MIX → agent | `cancel_task` |
| `<ns>/approvals/requests` · `/approvals/decisions/<agent>` | both | `approval_request` · `approval_decision` (must name `decided_by`, role supervisor) |
| `<ns>/knowledge/requests` · `/responses` · `/records` | both | `knowledge_request` · `knowledge_response` · `knowledge_record` |

Example task (the brief's structure, kept), taken from the end-to-end run:
```json
{
  "message_type": "task_request",
  "task_id": "TASK-005",
  "target_capability": "train_operator",
  "parameters": {
    "procedure_id": "s1-xarm850",
    "trainee": "Newcomer A"
  },
  "priority": "normal",
  "requested_by": "operations_agent",
  "timestamp": "2026-12-10T12:02:09.732Z"
}
```
The agent's response:
```json
{
  "message_type": "task_response",
  "message_id": "agent-xr-glasses-01-50",
  "agent_id": "agent-xr-glasses-01",
  "timestamp": "2026-12-10T12:02:09.739Z",
  "task_id": "TASK-005",
  "in_reply_to": null,
  "target_capability": "train_operator",
  "decision": "request_approval",
  "reason_code": "APPROVAL_REQUIRED",
  "reason": "Training at machine station S1 is a training draft: a supervisor must approve and be present.",
  "approval_id": "APR-task-005-50",
  "approver_role": "supervisor"
}
```

## 6. Task evaluation and execution workflow
Evaluation (`evaluateTask` in `src/agent-core.js`, pure and unit-tested). It stops at the first check that fails:

1. Addressed to another agent (`target_agent`)? → ignore.
2. Well formed (`message_type`, `task_id`, `target_capability`)? → else **reject** `MALFORMED`.
3. Capability supported? → else **reject** `UNSUPPORTED_CAPABILITY` (lists the supported ones).
4. Safety task (`priority` emergency / safety_stop)? → **reject** `SAFETY_TASK` ("use the machine's e-stop").
5. Authorized on MIX? → else **unavailable** `NOT_AUTHORIZED`.
6. Free (no task, approval or local training in progress)? → else **unavailable** `BUSY`.
7. Battery ≥ 20 %? → else **unavailable** `LOW_BATTERY`.
8. Required information present? → else **request_info** `MISSING_INFO` (lists the missing fields and allowed values).
9. Approved program / known station? → else **reject** `UNKNOWN_PROGRAM` / `UNKNOWN_STATION`.
10. Program ready (validated file)? → else **unavailable** `PROGRAM_NOT_READY`.
11. Within limits (≤30 min, text ≤160, hazard ≤120, fits the display)? → else **reject** `OUTSIDE_LIMITS`.
12. Machine station? → **request_approval** `APPROVAL_REQUIRED` (supervisor). Otherwise → **accept**.

Execution:
1. **Prepare.** Load the approved procedure, or build the 2-step task template, and validate it. Report `ready`.
2. **Offer.** The glasses show *Task from MIX* with Start / Decline. Start is the wearer's confirmation, and nothing starts without it.
3. **Run.** The M3 Trainer runs unchanged. Each trainer event is reported as an `execution_update`: started, progress (step / total / %), hazard_acknowledged, paused, resumed, help_requested.
4. **Finish.** The agent reports `completed` with metrics, or `interrupted`, `declined` or `failed` with the reason. It publishes a `knowledge_record` with automatic observations.
5. **Safe state.** No task on the glasses, the training list is shown and the status is published. The wearer presses Home or takes the next task.

## 7. Safety and human-approval rules
(also in `agent/profile.json` → `safety`, and in KO-XR-04)

| | Rules |
|---|---|
| **Automatic** | Check in; publish identity, capabilities, status and heartbeats · evaluate tasks and reply with a reason · accept desk-only tasks that pass every check · load and validate approved procedure files · report progress and results · pause the active task when the MIX link or authorization is lost · answer knowledge requests · record run results |
| **Needs a human** | Any task at a machine station: a named supervisor on the Task Board · starting any MIX task: the wearer pinches Start (or declines) · resuming after any pause, including after an outage: the wearer · stopping early: the wearer confirms · adding or changing procedure files: instructor approval, outside the agent |
| **Prohibited** | Commanding, starting or stopping any machine · acting as an e-stop, guard or interlock · accepting emergency or safety-stop tasks · showing steps that are not in an approved file or the task text (no AI-generated instructions) · skipping a hazard acknowledgement · resuming automatically · hiding faults, missing information or failed checks · taking MIX tasks without authorization |
| **Forced safe state** | MIX link lost → pause and warn; re-check-in and re-state the task on reconnect · authorization expired or revoked → pause, UNAVAILABLE, disconnect, check in again after 30 s · invalid program → FAULTED · help → PAUSED · battery <20 % → no new tasks · app closed → OFFLINE (last will) |

An approval only counts if it arrives on the decisions topic with `approver_role: supervisor` and a name in `decided_by`. An unnamed approval is ignored and reported (`approval_ignored`).

## 8. Source code

| File | What it does |
|---|---|
| `src/agent-core.js` | **Machine Agent**: evaluation, 11 states, approvals, leases, execution mapping, safe state, knowledge (no DOM, no network) |
| `src/mix-topics.js` | Topic map and broker list |
| `src/mix-link.js` | MQTT over WSS client: last will, subscriptions, reconnect, ignores replaced connections |
| `src/mix-sim.js` | **MIX simulator**: leases, agent registry, Task Board, approvals, knowledge; 8 scenario presets |
| `src/mix-board.js`, `mix.html` | Task Board page |
| `src/trainer-core.js` | Approved deterministic program (M3, unchanged) |
| `src/app.js` | Glasses screens: MIX status, task offer, approval line, MIX pause reasons, station scan |
| `src/scan.js`, `qr/` | Station QR scanning and the printable QR sheet (v2.1) |
| `agent/profile.json` | Identity and capability profile |
| `knowledge/*.json` | Knowledge Objects |
| `tests/agent.test.mjs`, `tests/helpers.mjs` | 17 agent scenario tests (in-memory broker, fake clock) |
| `tools/e2e_scenarios.py`, `tools/local-broker.cjs` | End-to-end run: real broker, real pages, headless Chrome |

## 9. Configuration and deployment
1. **Deploy** the folder as before (Cloudflare). The app is at `/`, the Task Board at `/mix.html`.
2. **Glasses:** open the IntelliGuide Web App (same entry as M3). The list screen shows `MIX ● ready for tasks` once it has checked in.
3. **Task Board:** open `https://<your-site>/mix.html` on a laptop. Type your name in *Approving as*.
4. **Demo:** click a preset task. The glasses offer it, and the board shows every message live.

URL options (app and board): `?broker=wss://…` (default: HiveMQ public, then EMQX) · `?ns=…` (default `intellimake/ie6000/p1`; app and board must match) · board `?lease=120` (authorization lease in seconds) · app `?mix=0` (trainer only) · app `?debug=1` (agent log on a desktop).
Local, no internet: `npm install --no-save aedes@0.51 websocket-stream` → `node tools/local-broker.cjs` → open both pages with `?broker=ws://localhost:9001`.
Tests: `npm test` (35) · end to end: `python3 tools/e2e_scenarios.py` (needs the local broker and `python3 -m http.server 8765`).

## 10. Test plan and results

**Process:** (1) unit-test the decision logic → (2) scenario tests with the real agent, MIX simulator and Trainer on an in-memory broker with a fake clock → (3) end to end with a real MQTT broker, the real glasses page (600 × 600) and the real Task Board in headless Chrome, including network loss → (4) ⏳ on the real glasses during the demo.

### 10a. Required scenarios, end to end (real broker, 2026-12-10): 12 / 12 PASS
| ID | Scenario | Expected | Observed | Result |
|---|---|---|---|---|
| E1 | Check-in | Identity, 3 capabilities, AVAILABLE, lease | Shown on the Task Board with lease | PASS |
| E2 | Valid task (g0 desk training) | accept → ready → started → 8 × progress → completed | Exactly that, plus hazard_acknowledged | PASS |
| E3 | Missing information | request_info (procedure_id), AWAITING_INFO, accept after info | As expected | PASS |
| E4 | Outside capabilities (`move_material`) | reject UNSUPPORTED_CAPABILITY | reject, with the supported list | PASS |
| E5 | Unavailable (wearer in a local training) | unavailable BUSY; training not interrupted | As expected; trainer still RUNNING | PASS |
| E6 | Needs approval (S1 training) | request_approval; nothing on the glasses; offered after a named approval | AWAITING_APPROVAL, glasses IDLE, then "Approved by Dr. Lab Supervisor" | PASS |
| E7 | Successful completion | completed with metrics + run record | completed · 8 steps · observation captured | PASS |
| E8 | Interrupted (help, then stop) | help_requested, paused, interrupted with reason | As expected | PASS |
| E9 | Loss of MIX communication | paused (link lost), OFFLINE via last will, late report on reconnect, no auto-resume | As expected | PASS |
| E10 | Authorization expires | paused (auth ended), UNAVAILABLE → OFFLINE, re-check-in later, no auto-resume | As expected | PASS |
| E11 | Emergency request; unknown program | reject SAFETY_TASK; reject UNKNOWN_PROGRAM | As expected | PASS |
| E12 | Knowledge request ("safety") | knowledge_response with KO links | KO-XR-04 returned | PASS |

Evidence: `docs/e2e-results.json`, `docs/e2e-mix-log.json` (all 135 MIX messages), `docs/e2e-shots/*.png`.

### 10b. Agent scenario tests (`npm test`): 17 / 17 PASS
A01 check-in · A02 valid task → completed · A03 missing info → accepted · A03b info timeout · A04 outside capabilities · A05 busy / low battery / not authorized / local training · A06 approval with a named supervisor (an unnamed approval is ignored) · A06b denied / approval timeout · A07 Case 2 task at S7 · A08 stop, help, decline, MIX cancel (paused, never yanked), offer timeout · A09 MIX link loss · A10 lease expiry and revocation · A11 emergency, unknown program, text too long, unknown station, malformed · A12 knowledge and tasks addressed to other agents · A13 program not ready · A14 every message has type, agent ID, timestamp, task ID · A15 evaluation is deterministic. Plus the 15 M3 Trainer tests (all pass).

### 10c. On the glasses ⏳
| ID | Test | Expected | Result |
|---|---|---|---|
| G1 | App v2.0 opens; list shows `MIX ● ready for tasks` | Connected through the phone's internet | ⏳ |
| G2 | Valid task from the Task Board; Start with a pinch; finish | Board shows progress and completed | ⏳ |
| G3 | S1 task: approve on the board; glasses show "Approved by …" | As E6 | ⏳ |
| G4 | Phone in Airplane Mode mid-task | "MIX link lost", paused; reported after reconnect | ⏳ |

### 10d. Issue log
| # | Found by | Problem | Fix |
|---|---|---|---|
| I1 | E2E E10 | After the authorization ended, MIX still saw `PAUSED`, so it looked as if the task could continue | Status is `UNAVAILABLE` ("authorization expired; task on hold") whenever a held task has no valid authorization |
| I2 | E2E E9 | When the network drops silently, MQTT only notices after the keep-alive, and messages sent in between were lost | Keep-alive 15 s → 10 s. The agent re-states the task (`resync`) after every reconnect, and reports queued events late (`reported_late`) |
| I3 | E2E E10 | A late `close` from an old connection opened a second connection, so the agent processed messages twice | `mix-link.js` keeps one connection and ignores events from replaced ones |
| I4 | E2E E10 | During the 300 ms before disconnecting, the agent checked in again and was re-authorized at once | A `closing` flag blocks check-ins and grants until the agent has reconnected |
| I5 | Unit A05 | An agent refused at check-in disconnected and looped | A refused agent stays connected and visible as `UNAVAILABLE` ("MIX refused the check-in") |
| I6 | Screen review | Desk task showed "SUPERVISOR MUST BE PRESENT" | Tag shown only at machine stations |
| I7 | E2E smoke | Public API change landed on the wrong object | Agent status moved to `window.IntelliGuide.status().agent` |

## 11. End-to-end demonstration (video script, ≈ 5 min)
1. **Check-in (0:00).** Open the Task Board on a laptop, then the app on the glasses. The board shows the agent's identity and capabilities, `AVAILABLE`, and "authorized until …". The glasses show `MIX ● ready for tasks`.
2. **Task (0:45).** Click *Needs approval (S1 training)*. The board shows `request_approval` and an approval card. The glasses show "task waiting for approval".
3. **Approval (1:15).** Type your supervisor's name and click Approve. The glasses show "Task from MIX · Approved by …".
4. **Execution (1:45).** Pinch Start and go through the steps. Acknowledge the hazard. The board's progress bar moves and the log fills.
5. **Completion (3:00).** "Reported to MIX". The board shows `completed` and a run record with observations.
6. **Abnormal cases (3:30).**
   - *Outside capabilities*: rejected with a reason.
   - *Missing information*: Send info, then accepted.
   - Start a task, then put the phone in Airplane Mode. The glasses show "MIX link lost". When the phone comes back, the board shows "reported after reconnect".
7. **Knowledge (4:30).** Ask for "safety". The board lists KO-XR-04 with a link.

## 12. Knowledge Objects
| ID | Knowledge Object | File / link |
|---|---|---|
| KO-XR-01 | Identity and capability profile | `agent/profile.json` |
| KO-XR-02 | Standard operating procedure IG-SOP-002 (incl. Neural Band guide) | website → 02 Operate |
| KO-XR-03 | Approved machine programs | `procedures/*.json` |
| KO-XR-04 | Safety checklist and governance rules | `knowledge/safety.json` |
| KO-XR-05 | MIX topics and message definitions (real examples) | `knowledge/message-definitions.json` |
| KO-XR-06 | Test results | this report, `docs/e2e-results.json` |
| KO-XR-07 | Common faults and recovery (12) | `knowledge/faults.json` |
| KO-XR-08 | Lessons learned (13) | `knowledge/lessons-learned.json` |
| KO-XR-09 | Program documentation (M3) | `docs/M3-REPORT.md` |
| — | Run records (one per task, generated live) | `<ns>/knowledge/records` |

The agent serves the index on request (`knowledge_request`, optional topic filter) and links each object.

## 13. Final reflection (draft: edit in your own words)
**What worked.**
- Keeping the M3 Trainer unchanged and adding the agent as a separate, deterministic layer: every decision can be unit-tested.
- Two levels of human control: the supervisor approves on MIX, and the wearer still chooses to start.
- Testing over a real broker with a real network drop. It found problems the in-memory tests couldn't (I1–I4).

**What did not work (yet).**
- MIX doesn't exist, so the "credentials" are a simulated lease, not real authentication.
- The glasses can't send the business-card photo to MIX: a Web App has no camera access.

**Current limitations.**
- The public test broker has no security or privacy, and anyone who knows the namespace can read or post.
- Run records are only stored by whoever listens; MIX has no database.
- The station procedures are still training drafts.
- The display never sleeps, so the "pause on sleep" safety net doesn't work on this device.
- Not yet tested on the real glasses (section 10c).

**Lessons learned.** See KO-XR-08. In short:
- On these glasses, the browser behaves differently from desktop Chrome, so test on the device.
- Connection loss is silent, so always re-state where a task stands after reconnecting.
- An agent's "status" must never sound more capable than it is.

**Recommended next steps.**
- A real MIX broker with per-agent credentials and topic permissions (TLS + username/password or tokens).
- A Device Access Toolkit phone app for the camera, to send the business-card photo to MIX.
- An inactivity timer to replace pause-on-sleep.
- Offline caching of approved procedures.
- Supervisor approval from a phone notification.
- Connect to the other students' machine agents, so that the xArm agent's `JOB_COMPLETE` triggers a glasses task at the next station.
