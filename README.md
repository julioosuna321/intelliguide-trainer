# IntelliGuide Trainer + Glasses Agent

A step-by-step machine-training **Web App for Meta Ray-Ban Display glasses**, built for the IntelliMake Phase 1 Factory (IE 6000). Version 2.0 adds a **Machine Agent** that connects the glasses to MIX (Assignment 4).

- **Program (Assignment 3).** The wearer picks a training, and the glasses show one step at a time. Hazard steps must be acknowledged before they can be completed. The wearer confirms each step with a Neural Band pinch. The app records cycle time, back/help/pause counts and an event log.
- **Agent (Assignment 4).** The glasses check in with MIX, publish their identity and capabilities, and evaluate tasks from the Task Board (accept, reject, request info, request approval, unavailable). They run approved programs only and report progress and results over MQTT.

> **Scope:** it never commands or moves any factory machine. It guides people and reports what they did.
> **Safety:** the machine procedures (`s1`–`s7`) are **training drafts**, not approved SOPs. Use them only with a supervisor present. The glasses are not safety eyewear.

---

## Folder structure

```
intelliguide-trainer/
├── index.html                 # 600×600 page the glasses load (trainer + Machine Agent)
├── mix.html                   # simulated MIX Task Board (open on a laptop)
├── src/
│   ├── trainer-core.js        # deterministic state machine: the approved program (M3)
│   ├── agent-core.js          # Machine Agent: task evaluation, states, approvals, safe state (M4)
│   ├── mix-topics.js          # MIX topic map and broker list
│   ├── mix-link.js            # MQTT over secure WebSocket: last will, reconnect
│   ├── mix-sim.js             # MIX simulator: leases, Task Board, approvals, knowledge
│   ├── mix-board.js           # Task Board page
│   ├── app.js                 # glasses screens, input, history/back, agent wiring
│   └── style.css              # additive-display styling (black = transparent)
├── agent/profile.json         # machine identity and capability profile
├── knowledge/                 # Knowledge Objects (index, safety, faults, messages, lessons)
├── procedures/                # approved programs: g0 desk check + S1–S6 training drafts
├── vendor/mqtt.min.js         # MQTT.js 5.17.0 (browser build)
├── vendor/jsQR.js             # jsQR 1.4.0 QR decoder (loaded only when scanning)
├── src/scan.js                # station QR scanning (v2.1)
├── qr/                        # printable station QR sheet (qr/index.html + SVGs)
├── tests/                     # 35 automated tests (node --test)
├── tools/                     # local MQTT broker, end-to-end runner, QR sheet generator
├── docs/M3-REPORT.md          # Assignment 3: program
├── docs/M4-REPORT.md          # Assignment 4: Machine Agent (all deliverables)
├── docs/e2e-*                 # end-to-end results, MIX message log, screenshots
└── package.json
```

## Run it

### 1. On a computer (development)
Requires Python 3 (any OS). Modules and `fetch()` don't work from `file://`, so serve the folder:

```bash
cd intelliguide-trainer
python3 -m http.server 8000
```

Open `http://localhost:8000` and make the window 600 × 600. Useful URLs:

| URL | What it does |
|---|---|
| `/` | Training list |
| `/?procedure=g0-preuse` | Opens a training directly (job parameter) |
| `/?debug=1` | Shows the event log and saved runs (window wider than 900 px) |

For a more realistic preview, install Meta's **Meta Ray-Ban Display Web App Simulator** Chrome extension, which recreates the 600 × 600 additive display and D-pad input.

Controls on a computer: **Tab** / **Shift+Tab** to move focus, **Enter** to press, browser **Back** for the Back gesture.

### 2. Run the tests
Requires Node.js 18+.

```bash
npm test          # or: node --test tests/*.test.mjs
```

### 3. On the glasses
Web Apps must be served over **HTTPS**. Any static host works; for example, Cloudflare Pages:

1. Workers & Pages → Create → Pages → upload this folder → Deploy. You get `https://<name>.pages.dev`.
2. In the **Meta AI** phone app, enable **Developer Mode**: Settings → App Info → tap the app version 5 times → turn on the toggle.
3. In the Meta AI app, go to **App Connections → Web Apps** and add your URL.
4. Open it on the glasses. **Swipe** moves between buttons, **pinch** presses, and **Back** goes to the previous step.

> Developer preview: menus may move between app versions. Check Meta's Web Apps docs if a step looks different.

## How it works

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> READY: load(procedure) valid
    IDLE --> FAULT: load fails / invalid
    READY --> RUNNING: start (step 1)
    RUNNING --> HAZARD_ACK: next step has a hazard
    HAZARD_ACK --> RUNNING: confirm = "I understand"
    RUNNING --> RUNNING: confirm (next step)
    RUNNING --> COMPLETE: confirm on last step
    RUNNING --> RUNNING: back (previous step)
    RUNNING --> READY: back on step 1
    RUNNING --> PAUSED: pause / help / display sleep
    HAZARD_ACK --> PAUSED: pause / help / display sleep
    PAUSED --> HAZARD_ACK: resume (hazard step)
    PAUSED --> RUNNING: resume
    RUNNING --> ABORTED: abort
    PAUSED --> ABORTED: abort (confirmed)
    COMPLETE --> READY: run again
    ABORTED --> READY: start over
    FAULT --> IDLE: back to list
```

Safety rules built into the logic:
- A **hazard** must be acknowledged before its step can be confirmed, and it is shown again after going back or resuming.
- **Confirm does nothing while paused**, so there's no accidental progress.
- **Display sleep pauses the run** where the browser reports it (the Meta Ray-Ban Display does not; see M3 R9), and resuming is always an explicit choice.
- **Stopping asks for confirmation.**
- **A bad or missing procedure file goes to FAULT** instead of showing partial steps.

## Machine Agent and MIX (Assignment 4)

The app is also a **Machine Agent** on MIX. MIX doesn't exist yet in IntelliMake, so `mix.html` simulates it over a real MQTT broker. Full write-up: `docs/M4-REPORT.md`.

**Run the demo**
1. Deploy the folder (as above). The app is at `/`, the Task Board at `/mix.html`.
2. Open the Task Board on a laptop and type your name under *Approving as*.
3. Open the app on the glasses. The list shows `MIX ● ready for tasks` once it has checked in.
4. Click a preset task on the board. The glasses offer it (Start / Decline), and the board shows every message live.

**Options (URL parameters, app and board)**

| Parameter | Default | Use |
|---|---|---|
| `broker` | `wss://broker.hivemq.com:8884/mqtt`, then `wss://broker.emqx.io:8084/mqtt` | MQTT over WebSocket URL |
| `ns` | `intellimake/ie6000/p1` | topic namespace: app and board must match |
| `lease` (board) | `120` | authorization lease in seconds |
| `mix=0` (app) | on | run the trainer without MIX |
| `debug=1` (app) | off | agent and event log on a desktop |

**Without internet:** `npm install --no-save aedes@0.51 websocket-stream`, then `npm run broker`, and open both pages with `?broker=ws://localhost:9001`.
**End-to-end test:** with the local broker and `python3 -m http.server 8765` running: `npm run e2e` (12 scenarios, results in `docs/e2e-results.json`).

> The public broker is shared and has no security: it is fine for a class demo, not for real data. A real MIX would assign credentials, TLS and topic permissions.

## Station QR codes (v2.1)

Each station has a printed QR code. On the glasses, choose **Scan station QR** (the first box on the list) and look at the code: the station's training opens, and the agent tells MIX where the wearer is (`<ns>/agents/<id>/location`).

- **Print the codes:** open `/qr/` on the deployed site and print (7 cards, 2 pages). To regenerate for another address: `pip install segno` and `python3 tools/make_qr.py https://<your-app>/`.
- **Each code is a normal link** (`/?procedure=s1-xarm850&station=S1`), so a phone camera opens the same training in a browser.
- **Camera:** Web Apps get the glasses camera through `getUserMedia` only after Meta's camera update for Web Apps reaches the glasses, and Meta ties camera access to developer verification. Without it, the app says "No camera for Web Apps" and the wearer picks from the list.
- **Decoding:** the built-in `BarcodeDetector` when the browser has it, otherwise `vendor/jsQR.js` (loaded on the first scan).

## JavaScript interface

The page exposes `window.IntelliGuide` (used by the agent and by tests):

| Call | Type | Returns / effect |
|---|---|---|
| `listProcedures()` | query | available trainings |
| `loadProcedure(id)` | command + parameter | `READY` or `FAULT` |
| `start()` `confirm()` `back()` `pause()` `resume()` `help()` `abort()` `reset()` `home()` | commands | `{ok:true}` or `{ok:false, error:'INVALID_IN_STATE'}` |
| `scan()` / `cancelScan()` / `scanned()` | command / status | start or stop a station QR scan; last scanned station |
| `status()` | status | state, procedure, step, totalSteps, pauseReason, fault, metrics, and `agent` (state, reason, task, connected) |
| `agent()` | object | the Machine Agent (history, offer, state) |
| `events()` / `on(fn)` | events | `JOB_STARTED`, `STEP_CONFIRMED`, `HAZARD_SHOWN`, `HELP_REQUESTED`, `JOB_COMPLETE`, `JOB_ABORTED`, `FAULT`, … |
| `runs()` | data | completed runs saved on the device (cycle times) |

## Add or edit a training

Create `procedures/<id>.json`:

```json
{
  "id": "s7-shipping", "title": "Shipping check", "station": "S7 · Shipping", "short": "Shipping",
  "version": "0.1-draft", "approved": false, "estMinutes": 5,
  "steps": [
    { "id": "s7-1", "title": "Check the box", "text": "Card boxed and taped; label correct." }
  ]
}
```

Add it to `procedures/index.json` (with a `short` name for its box on the list screen), then run `npm test`, which checks every file. Limits: up to 30 steps, titles of 40 characters or fewer, text of 160 or fewer, and hazards of 120 or fewer, so each step fits the 600 × 600 display.

## Credits

The procedure content is summarised from classmates' IE 6000 machine guides (S2 conveyor, xArm, xTool) and Meta's Ray-Ban Display documentation. Meta, Ray-Ban and Neural Band are trademarks of their owners.
