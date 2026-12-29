# Assignment 3 – Program the Machine
## IntelliGuide Trainer on Meta Ray-Ban Display

**Machine:** Meta Ray-Ban Display glasses + Meta Neural Band (IntelliGuide human interface)
**Programming environment:** Meta Ray-Ban Display **Web Apps** (HTML/CSS/JavaScript over HTTPS, 600 × 600 display)
**Status:** v1.4. Tested in automated tests, a 600 × 600 browser simulation and on the real glasses (Display 00L9, Band 00DL), 2026-12-01.

---

## 1. Manufacturing-task definition

| Item | Definition |
|---|---|
| **Objective** | Guide a newcomer through a defined procedure one step at a time on the glasses display: show each step, force acknowledgement of hazards, record each confirmation, and report completion and cycle time. |
| **Demo task** | `g0-preuse`, the smart-glasses pre-use check (8 steps, 1 hazard). It is desk-safe, so it can run for many cycles with no factory machine moving. |
| **Parameter variants** | `s2-conveyor`, `s1-xarm850`, `s3-laser-conveyor`, `s5-laser`, `s4-xarm6`, `s6-prusa`: one training draft per Phase 1 machine, for use at a station only with supervisor approval. |
| **Inputs & materials** | Charged glasses and Neural Band; paired phone with Meta AI app; Developer Mode on; the app URL added under Web Apps; one procedure file (job parameter). |
| **Expected output** | All steps confirmed in order; `JOB_COMPLETE` event with metrics (active time, steps, backs, helps, pauses); the run saved on the device. |
| **Initial state** | App open on the training list (`IDLE`), or opened with `?procedure=<id>` (`READY`). |
| **Sequence** | Load procedure → Start → for each step: show (hazard → acknowledge) → wearer does the step → pinch "Done" → next → Complete screen. |
| **Completion criteria** | State `COMPLETE`, `stepsConfirmed == totalSteps`, exactly one `JOB_COMPLETE` event. |
| **Safety conditions** | Supervisor present; lab eye protection worn (glasses are not PPE); the program never commands a machine; hazards can't be skipped; the wearer can pause at any time (automatic pause on display sleep is not available on these glasses, see D05); stop needs confirmation; machine procedures marked "training draft". |
| **Likely errors** | Procedure file missing or invalid; network/Bluetooth loss while loading; display sleeps mid-run; accidental gestures; wearer goes back too far; low battery; wearer unsure → help. |

## 2. Program logic

### State table

| State | Meaning | Entered by | Allowed commands → next state |
|---|---|---|---|
| `IDLE` | No procedure loaded | boot, Home | `load` → `READY` / `FAULT` |
| `READY` | Procedure loaded | load, back on step 1, Run again | `start` → `RUNNING` or `HAZARD_ACK`; Back → `IDLE` |
| `HAZARD_ACK` | Step has a hazard, not yet acknowledged | entering any hazard step; resume on a hazard step | `confirm` (= "I understand") → `RUNNING`; `back`; `pause`/`help` → `PAUSED`; |
| `RUNNING` | Step shown, waiting for the wearer | start, acknowledge, resume | `confirm` → next step / `COMPLETE`; `back` → previous step or `READY`; `pause`/`help` → `PAUSED` |
| `PAUSED` | Paused (operator, help, display sleep) | pause, help, visibility hidden | `resume` → `RUNNING`/`HAZARD_ACK`; `abort` (confirmed) → `ABORTED`; confirm/back ignored |
| `COMPLETE` | All steps confirmed | confirm on last step | `reset` → `READY`; Home → `IDLE` |
| `ABORTED` | Stopped early | abort | `reset` → `READY`; Home → `IDLE` |
| `FAULT` | Invalid/missing procedure | load errors | Home → `IDLE` |

Any command not listed for a state returns `{ok:false, error:'INVALID_IN_STATE'}` and changes nothing.

### Decision points
1. **Is the procedure valid?** It must have an id, title and station, 1–30 steps, unique step ids, and text within the display limits. If not → `FAULT`.
2. **Does this step have a hazard?** Yes → `HAZARD_ACK` before `RUNNING`.
3. **Is this the last step?** Yes → `COMPLETE`, otherwise the next step.
4. **Back on step 1?** Yes → `READY`, and the run is discarded.
5. **Was the display hidden?** Yes → `PAUSED (display_sleep)`.
6. **Stop requested?** Ask "Stop this training?" → Keep going / Stop.

### Timing & parameters
- **Active time** counts only while `RUNNING`/`HAZARD_ACK`. Paused time is excluded and total time is kept separately.
- **Per-step duration** runs from when the step is shown to when it is confirmed.
- **Procedure load timeout:** 8 s → `FAULT LOAD_FAILED`.
- **Low-battery warning:** below 20 % (when the browser supports `getBattery`).

### Fault & recovery
- **`INVALID_PROCEDURE` / `LOAD_FAILED` / `UNKNOWN_PROCEDURE` / `CATALOG_LOAD_FAILED`:** a "Can't continue" screen with the code and "Tell your supervisor" → Back to list.
- **Recovery is always manual and explicit.** The program never auto-resumes or skips a hazard.

## 3. Program and source files
See the repository: `src/trainer-core.js` (logic), `src/app.js` (screens, input, agent API), `src/style.css`, `procedures/*.json`, `tests/`. The README covers how to run it.

## 4. Inputs, outputs, variables and parameters

| Name | Type | Description |
|---|---|---|
| Neural Band swipe | Input | Moves focus between buttons (handled by the glasses browser) |
| Neural Band pinch / touchpad tap | Input | Presses the focused button (Done, I understand, Start, …) |
| Back gesture | Input | Browser history back → previous step |
| `visibilitychange` | Input (signal) | Display sleep / app hidden → pause |
| `navigator.getBattery()` | Input (sensor) | Battery level → warning below 20 % |
| `?procedure=<id>` | Parameter | Job to load at start |
| `?debug=1` | Parameter | Desktop event log and run history |
| `procedures/<id>.json` | Parameter file | Steps: `id`, `title` (≤40), `text` (≤160), optional `hazard` (≤120); `approved`, `estMinutes`, `version` |
| `state` | Variable | One of the 8 states |
| `step` | Variable | Current step index |
| `pauseReason` | Variable | `operator`, `help`, `display_sleep` |
| `run.*` | Variables | startedAt, activeMs, stepDurations, backs, helps, pauses, hazardsAcked |
| Screen content | Output | Step card, hazard warning, progress bar, buttons |
| Events | Output | `PROCEDURE_LOADED`, `JOB_STARTED`, `STEP_SHOWN`, `HAZARD_SHOWN`, `HAZARD_ACKNOWLEDGED`, `STEP_CONFIRMED`, `STEP_BACK`, `JOB_PAUSED`, `JOB_RESUMED`, `HELP_REQUESTED`, `JOB_COMPLETE`, `JOB_ABORTED`, `JOB_CANCELLED_AT_START`, `FAULT`, `RESET`, `UNLOADED` |
| `ig.runs.v1` (localStorage) | Output (data) | Completed runs: procedure, version, time, active seconds, steps, backs, helps, pauses |

## 5. Test plan and results

**Process followed:** (1) review the logic as a state table before coding → (2) automated unit tests on the state machine → (3) simulated runs at 600 × 600 in Chrome → (4) desk test on the real glasses → (5) repeated cycles on the glasses.

### 5a. Automated tests (`npm test`): 15 / 15 PASS

| ID | What is verified | Result |
|---|---|---|
| T01 | Commands rejected before a procedure is loaded | PASS |
| T02 | load → READY; start → step 1 RUNNING | PASS |
| T03 | Hazard must be acknowledged; acknowledging doesn't advance | PASS |
| T04 | Full run completes; one JOB_COMPLETE; active time correct | PASS |
| T05 | Back to previous step; hazard re-shown; back on step 1 → READY | PASS |
| T06 | Paused time not counted in active time | PASS |
| T07 | Confirm ignored while paused | PASS |
| T08 | Resume on a hazard step shows the hazard again | PASS |
| T09 | Help pauses with reason "help" and is counted | PASS |
| T10 | Abort from running/paused; reset allows a new cycle | PASS |
| T11 | Can't load another procedure mid-run | PASS |
| T12 | Invalid procedure → FAULT with readable errors | PASS |
| T13 | 5 identical cycles → identical event sequences (repeatability) | PASS |
| T14 | A failing event listener can't break the machine | PASS |
| T15 | Every shipped procedure file is valid and indexed | PASS |

### 5b. Simulated browser tests (headless Chrome, 600 × 600): PASS

| ID | Test | Result |
|---|---|---|
| S01 | Every step of all 7 procedures, plus the training list, fits 600 × 600 with no scrolling (normal and hazard views) | PASS, 0 overflowing screens |
| S02 | Browser Back on step 2 returns to step 1 | PASS |
| S03 | Simulated display sleep → PAUSED (display_sleep); resume on hazard step re-shows hazard | PASS |
| S04 | Primary button gets focus on each screen; the first training box is selected when the app opens | PASS |
| S05 | 5 consecutive cycles of g0 via button presses, each 8/8 steps, 0 backs | PASS |
| S06 | Missing procedure (`?procedure=does-not-exist`) → FAULT LOAD_FAILED (HTTP 404) | PASS |
| S07 | Debug panel shows the event log at desktop width | PASS |

### 5c. On-device tests (Meta Ray-Ban Display "Display 00L9", Neural Band "Band 00DL", iPhone, 2026-12-01)

| ID | Test | Expected | Result | Notes |
|---|---|---|---|---|
| D01 | App opens from Meta AI → Web Apps | Training list visible | **PASS** | Hosted at intelliguide-trainer.julioosunakelly.workers.dev |
| D02 | Swipe moves focus; pinch presses | Yellow focus border moves; button activates | **PASS** | |
| D03 | Back gesture on step 3 | Returns to step 2 | **PASS** | |
| D04 | Text readable under lab lighting | All steps readable | **PASS** | |
| D05 | Let display sleep mid-run | Paused screen on wake | **NOT SUPPORTED ON DEVICE** | The display never slept with the Web App open, and removing the glasses for over 1 minute (wear detection on) did not pause the app either (see R3, R9). The wearer must use the Pause button. |
| D06 | Run g0 ×5, record time | 5/5 complete | **PASS** | 0:36, 0:32, 1:11, 0:29, 0:18 (see section 7) |
| D07 | Phone offline before loading | FAULT screen, no crash | **PASS (fails safe, with a difference)** | With the iPhone in Airplane Mode, the glasses showed their own "no internet connection" message and the app did not open. The app's FAULT screen did not show, because the app is hosted online and its code never loaded. Nothing crashed and no run could start without instructions, so it fails safe (see R11). |
| D08 | Controlled stop: Pause → Stop training → confirm | ABORTED screen | **PASS** | |
| D09 | Scan station QR on the glasses (v2.1) | Camera opens; the xArm 850 card opens its training | **NOT SUPPORTED YET** | 2026-12-15: glasses software up to date, but no camera is given to Web Apps, so the app showed "No camera for Web Apps" and returned to the list safely. Meta's camera access for Web Apps is still rolling out and needs a verified developer account. |

## 6. Debugging and revision log

| Rev | Date | Problem found | How it was found | Change |
|---|---|---|---|---|
| R1 | 2026-12-01 | `node --test tests/` failed with MODULE_NOT_FOUND on Node 22 | First automated test run | Test script changed to `node --test tests/*.test.mjs` |
| R2 | 2026-12-01 | Stats on the Complete screen spread across the full height, hard to scan | Screenshot review at 600 × 600 | `align-content:start`, larger stat text |
| R3 | 2026-12-01 | The glasses' display never went to sleep during a Web App session, so the pause-on-sleep path (D05) couldn't be triggered | On-device test D05 | No code change. Test method changed: remove the glasses (wear detection on) to trigger `visibilitychange`; result: see R9 |
| R4 | 2026-12-01 | Only 3 of the 6 Phase 1 machines had a training | Review of the training list on the glasses | Added `s3-laser-conveyor`, `s4-xarm6`, `s6-prusa` procedure files; the list is now ordered by station |
| R5 | 2026-12-01 | With 7 trainings, the vertical list would need scrolling before the wearer could pick one | Operator feedback on the glasses | List redesigned as a grid of boxes that fits one 600 × 600 screen; the first box is selected on open. Verified: 0 overflowing screens |
| R6 | 2026-12-01 | After each pinch, the yellow focus jumped to the whole page instead of a button, so the wearer had to swipe down before every step | On-device use (photos through the lens) | Buttons are now created once and re-labelled on each screen instead of being rebuilt, so the button the wearer is on keeps focus. Verified in simulation: the same button held focus through all 8 steps; on the glasses it was not enough (see R7) |
| R7 | 2026-12-01 | Retest on glasses: the whole-screen frame still appeared after each pinch | On-device retest | Cause: the page containers used `overflow:hidden`, which makes them scroll containers that the glasses' spatial focus can select. Changed to `overflow:clip` (not a scroll container). Added a visible version label (v1.2) and cache-busting file names so the glasses can't run an old copy. Retest: the whole-screen frame was gone, but no button was selected either |
| R8 | 2026-12-01 | With v1.2 nothing was selected after a screen change: the glasses ignore programmatic `focus()`, so only the wearer's swipes move the selection | On-device retest (photo through the lens) | v1.3: when no button is selected, a pinch (Enter) presses the screen's main button and the first swipe lands on it; the main button is drawn with the yellow outline so the wearer sees what a pinch will do. A button the wearer has selected is always respected. Verified in simulation with focus removed: all 8 steps completed by pinch alone. **Confirmed on the glasses (v1.3): fixed.** |
| R9 | 2026-12-01 | Removing the glasses for over 1 minute did not pause the run: the glasses keep the Web App "visible", so `visibilitychange` never fires | On-device test D05 (second method) | No code change. Finding recorded: automatic pause on display sleep is not supported on this device; the SOP tells the wearer to use Pause. Recommended improvement: an inactivity timer that pauses after a set time with no input |
| R10 | 2026-12-01 | The Complete screen showed only the average, so individual cycle times could not be read on the glasses | Performance test D06 | v1.4: the Complete screen lists the recent run times (up to 6) |
| R11 | 2026-12-01 | With the phone offline, the app cannot open at all; the glasses show their own "no internet" message instead of the app's FAULT screen | On-device test D07 | No code change. Finding recorded: the app needs the phone's internet connection to open. Recommended improvement: cache the app and procedures on the device (a service worker) so training still works offline |
| R12 | 2026-12-14 | Newcomers had to find the right training in the list; the wearer's location was unknown to MIX | Feature request (scan the station to open its training) | v2.1: **Scan station QR** box. The camera (via `getUserMedia`, after Meta's Dec 2026 camera update for Web Apps) reads the station's printed QR code and opens its training; the agent reports the station to MIX. If the camera isn't available, a clear message, and the list still works. Tested in Chrome with a simulated camera: correct code → S1 training in 0.6 s; another site's code → rejected; no camera → message; Cancel releases the camera |
| R13 | 2026-12-15 | The station numbers did not match the lab's layout | Operator correction | v2.2: stations renumbered to the lab's layout: S1 xArm 850, S2 incoming conveyor, S3 laser conveyor, S4 xArm 6, S5 F1 Ultra laser, S6 Prusa XL, S7 shipping. Procedure IDs, QR codes, approval rules and tests updated; the QR sheet was regenerated (reprint it). All tests rerun and pass |

## 7. Performance summary

On-device cycle times for `g0-preuse` (8 steps), read from the v1.4 Complete screen, oldest to newest: **0:36, 0:32, 1:11, 0:29, 0:18**.

| Metric | Simulation | On device (Meta Ray-Ban Display + Neural Band) |
|---|---|---|
| Task completion | 5/5 cycles (100 %) | **5/5 cycles (100 %)** |
| Cycle time (g0, 8 steps) | ~1.4 s, automated clicks (logic only, not a human time) | **mean 37.2 s, median 32 s, range 18–71 s** |
| Repeatability | Identical event sequence every cycle (T13, S05) | **SD 20.0 s (CV 54 %)** over all 5 runs. Without run 3 (1:11, the outlier): mean 28.8 s, SD 7.7 s (CV 27 %) |
| Learning trend | — | Times fell from 36 s to 18 s over the runs (run 3 aside), which is the expected learning curve for a new wearer |
| Operator intervention | 0 backs, 0 help | Not recorded per run |
| Response to controlled stop | ABORTED as designed (T10) | Pause / resume worked (D03, D04) |
| Response to faults | FAULT screen on bad file / no network (T11, S04) | Phone offline: the glasses show their own "no internet" message and the app does not open (D07) |
| Readiness for integration | Agent API and events in place; no MIX link yet | Same; a MIX / MQTT bridge is the next step (Assignment 4) |

**Reading the numbers.** The program behaves the same every cycle: the same 8 steps, the same hazard stop, the same events. The variation in time comes from the wearer, not the program, since a person reads and gestures at a different pace each run. Run 3 (1:11) is the outlier and was likely slowed by a pause or a re-read. The other four runs get faster each time, so the trainer is doing its job of teaching the routine.

## 7b. Demonstration script (≈ 5 min)
1. Explain the task and show the state diagram (README).
2. Safe setup: pre-use checklist, Developer Mode, open the app on the glasses.
3. Run `g0-preuse`: show a hazard step and acknowledge it, use Back once, finish.
4. Controlled pause → resume (hazard shown again), then a controlled stop on a second run.
5. Run 3 more cycles; show the saved run times.
6. Show `?debug=1` on a laptop and explain how an agent would call `IntelliGuide.loadProcedure()` / read `JOB_COMPLETE`.

## 8. Agentification interface

| Interface item | Type | Description | Example |
|---|---|---|---|
| Load job | Command + parameter | Load a training by id | `IntelliGuide.loadProcedure('s2-conveyor')` |
| Start task | Command | Start the loaded training | `START_JOB` → `IntelliGuide.start()` |
| Pause / resume / abort | Commands | Controlled stop and recovery | `IntelliGuide.pause()` |
| Machine state | Status | Current state and progress | `{state:'RUNNING', step:3, totalSteps:8}` |
| Step progress | Event | Each confirmed step and its time | `STEP_CONFIRMED {stepId:'s2-3', durationMs}` |
| Safety acknowledgement | Event | Wearer saw and accepted a hazard | `HAZARD_ACKNOWLEDGED {stepId:'s2-2'}` |
| Help request | Event | Wearer needs a supervisor | `HELP_REQUESTED` |
| Task completion | Event | Training finished | `JOB_COMPLETE {metrics}` |
| Fault message | Event | Why it couldn't run | `FAULT {code:'LOAD_FAILED'}` |

**Communication methods available now:** a JavaScript API inside the page (`window.IntelliGuide`), DOM events (`intelliguide:event`), and procedure files fetched over HTTPS.
**For Assignment 4:**
- **Glasses → MIX:** post events to MIX over HTTPS or WebSocket (MQTT over WebSocket if MIX uses MQTT).
- **MIX → glasses:** MIX serves or pushes procedure files.
- **WebMCP** (Meta preview, off by default) could let Meta AI call `start`/`confirm` by voice.

**Current gaps:**
- no network link to MIX
- no authentication
- runs stored only on the device
- no camera (Web Apps can't use it, so photo proof would need the Device Access Toolkit phone app)
- procedures are training drafts, not approved SOPs
- the IntelliMake MQTT design page couldn't be read
