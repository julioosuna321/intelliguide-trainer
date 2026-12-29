"""End-to-end scenario run for the IntelliGuide Machine Agent (Assignment 4).

Runs the real glasses app (600 x 600) and the real Task Board page in headless Chrome,
connected through a real MQTT broker, and records expected vs observed behaviour.

Needs:  pip install playwright   ·   a local broker: node tools/local-broker.cjs
        the repo served on http://localhost:8765  (python3 -m http.server 8765)
Run:    python3 tools/e2e_scenarios.py  →  docs/e2e-results.json + docs/e2e-shots/*.png
"""
import asyncio, json, os, sys, time
from playwright.async_api import async_playwright

BASE = os.environ.get("BASE", "http://localhost:8765")
BROKER = os.environ.get("BROKER", "ws://localhost:9001")
NS = f"e2e/run{int(time.time())}"
Q = f"broker={BROKER}&ns={NS}"
SHOTS = os.path.join(os.path.dirname(__file__), "..", "docs", "e2e-shots")
os.makedirs(SHOTS, exist_ok=True)
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
results = []

def record(id_, name, expected, observed, ok, shot=None):
    results.append({"id": id_, "scenario": name, "expected": expected, "observed": observed, "result": "PASS" if ok else "FAIL", "screenshot": shot})
    print(f"{id_} {'PASS' if ok else 'FAIL'}  {name}\n      observed: {observed}")

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=CHROME)
        gctx = await b.new_context(viewport={"width": 600, "height": 600})
        g = await gctx.new_page()
        bd = await (await b.new_context(viewport={"width": 1400, "height": 1000})).new_page()
        errs = []
        for name, page in (("glasses", g), ("board", bd)):
            page.on("pageerror", lambda e, n=name: errs.append(f"{n}: {e}"))

        async def agent():  return await g.evaluate("IntelliGuide.status().agent")
        async def tstate(): return await g.evaluate("IntelliGuide.status().state")
        async def task(tid): return await bd.evaluate(f"(() => {{ const t = MIX.tasks['{tid}']; return t ? {{ responses: t.responses.map(r => [r.decision, r.reason_code, r.reason]), updates: t.updates.map(u => [u.event, u.reason || u.detail || '']) }} : null }})()")
        async def post(i):   return await bd.evaluate(f"MIX.postTask(structuredClone(MIX_SCENARIOS[{i}].task)).task_id")
        async def shot(name, page=g):
            path = os.path.join(SHOTS, f"{name}.png"); await page.screenshot(path=path); return f"docs/e2e-shots/{name}.png"
        async def wait(ms=700): await g.wait_for_timeout(ms)
        async def until(fn, timeout=15000):
            t0 = time.time()
            while time.time() - t0 < timeout / 1000:
                if await fn(): return True
                await g.wait_for_timeout(200)
            return False
        async def finish_run():
            await g.evaluate("IntelliGuide.start()"); await wait(200)
            for _ in range(40):
                if await tstate() == "COMPLETE": break
                await g.evaluate("IntelliGuide.confirm()"); await g.wait_for_timeout(120)
        async def home():
            st = await tstate()
            if st in ("RUNNING", "HAZARD_ACK"): await g.evaluate("IntelliGuide.pause()")
            if await tstate() == "PAUSED": await g.evaluate("IntelliGuide.abort()")
            await g.evaluate("IntelliGuide.home()"); await wait(400)

        await bd.goto(f"{BASE}/mix.html?{Q}&lease=45"); await bd.wait_for_timeout(1000)
        await bd.fill("#approver", "Dr. Lab Supervisor")
        await g.goto(f"{BASE}/?{Q}")

        # E1 check-in
        ok = await until(lambda: bd.evaluate("(() => { const a = MIX.agents['agent-xr-glasses-01']; return !!(a && a.identity && a.capabilities && a.lease && a.status && a.status.state === 'AVAILABLE') })()"))
        a = await bd.evaluate("(() => { const a = MIX.agents['agent-xr-glasses-01']; return { name: a.identity.name, caps: a.capabilities.capabilities.map(c => c.id), state: a.status.state, lease: a.lease.expires_at } })()")
        s1 = await shot("e1-checkin"); await shot("e1-board", bd)
        record("E1", "Agent checks in with MIX and publishes identity, capabilities and availability",
               "MIX shows the agent with identity, 3 capabilities, AVAILABLE, and an authorization lease",
               f"{a['name']} · {', '.join(a['caps'])} · {a['state']} · authorized until {a['lease'][11:19]}", ok, s1)

        # E2 valid task → completed
        tid = await post(0); await wait()
        s_offer = await shot("e2-offer")
        await finish_run(); await wait(800)
        k = await task(tid); s2 = await shot("e2-complete")
        ev = [u[0] for u in k["updates"]]
        ok = k["responses"][0][0] == "accept" and ev[0] == "ready" and ev[-1] == "completed" and ev.count("progress") == 8
        record("E2", "Valid task the machine can perform (desk training g0-preuse)",
               "accept → ready (offered on the glasses) → started → 8 × progress → completed; run record captured",
               f"{k['responses'][0][0]} · {' → '.join(dict.fromkeys(ev))} · {ev.count('progress')} progress updates", ok, s_offer)
        rec = await bd.evaluate("MIX.knowledge.filter(k => k.message_type === 'knowledge_record').at(-1)")
        record("E7", "Successful task completion reported, with results captured as knowledge",
               "completed update with metrics; knowledge_record with outcome and observations",
               f"outcome {rec['outcome']} · {rec['metrics']['steps']} steps · {rec['metrics']['active_s']} s active · \"{rec['observations'][0]}\"",
               rec["outcome"] == "completed", s2)
        await home()

        # E3 missing information
        tid = await post(1); await wait()
        k = await task(tid); a = await agent()
        first = k["responses"][0]
        await bd.select_option(f"#tasks select[data-field='procedure_id']", "g0-preuse")
        await bd.click("#tasks button[data-act='info']"); await wait()
        k2 = await task(tid)
        s3 = await shot("e3-info-then-offer")
        ok = first[0] == "request_info" and a["state"] == "AWAITING_INFO" and k2["responses"][-1][0] == "accept"
        record("E3", "Task with missing information",
               "request_info naming the missing field (procedure_id); AWAITING_INFO; accepted once the info is sent",
               f"{first[0]} ({first[2]}) · agent {a['state']} · after info: {k2['responses'][-1][0]}", ok, s3)
        await g.click("text=Decline"); await wait()

        # E4 outside capabilities
        tid = await post(2); await wait()
        r = (await task(tid))["responses"][0]
        record("E4", "Task outside the machine's capabilities (move_material)",
               "reject with reason UNSUPPORTED_CAPABILITY; glasses unchanged", f"{r[0]} · {r[1]} · {r[2]}",
               r[0] == "reject" and r[1] == "UNSUPPORTED_CAPABILITY" and await tstate() == "IDLE")

        # E5 machine unavailable (busy with a local training)
        await g.evaluate("IntelliGuide.loadProcedure('g0-preuse')"); await wait(400)
        await g.evaluate("IntelliGuide.start()"); await wait(400)
        tid = await post(0); await wait()
        r = (await task(tid))["responses"][0]
        s5 = await shot("e5-busy-local")
        record("E5", "Machine unavailable or not ready (wearer already in a local training)",
               "unavailable · BUSY with the reason; the running training is not interrupted",
               f"{r[0]} · {r[1]} · {r[2]} · trainer still {await tstate()}",
               r[0] == "unavailable" and r[1] == "BUSY" and await tstate() in ("RUNNING", "HAZARD_ACK"), s5)
        await home()

        # E6 human approval (S1 training)
        tid = await post(3); await wait()
        k = await task(tid); a = await agent(); before = await tstate()
        await bd.screenshot(path=os.path.join(SHOTS, "e6-board-approval.png"))
        await bd.click("#approvals button[data-act='approve']"); await wait(900)
        k2 = await task(tid); s6 = await shot("e6-approved-offer")
        apr = await bd.evaluate("Object.values(MIX.approvals).at(-1).decision")
        ok = k["responses"][0][0] == "request_approval" and a["state"] == "AWAITING_APPROVAL" and before == "IDLE" and [u[0] for u in k2["updates"]][-2:] == ["approved", "ready"]
        record("E6", "Task requiring human approval (training at machine station S1)",
               "request_approval; nothing shown on the glasses until a named supervisor approves; then offered with 'Approved by'",
               f"{k['responses'][0][0]} · agent {a['state']} · glasses {before} before approval · {apr['decision']} by {apr['decided_by']} → {' → '.join(u[0] for u in k2['updates'])}", ok, s6)
        await g.click("text=Decline"); await wait()

        # E8 interrupted: expert task, help, then stop
        tid = await post(4); await wait()
        await g.evaluate("IntelliGuide.start()"); await wait(300)
        await g.evaluate("IntelliGuide.confirm()"); await wait(300)
        await g.evaluate("IntelliGuide.help()"); await wait(500)
        s8a = await shot("e8-help")
        await g.evaluate("IntelliGuide.abort()"); await wait(700)
        k = await task(tid); ev = [u[0] for u in k["updates"]]
        s8 = await shot("e8-stopped")
        record("E8", "Interrupted or failed task (expert task at S7: help requested, then stopped)",
               "help_requested and paused reported; interrupted with the reason; run record captured",
               f"{k['responses'][0][0]} · {' → '.join(dict.fromkeys(ev))} · reason: {k['updates'][-1][1]}",
               "help_requested" in ev and ev[-1] == "interrupted", s8a)
        await home()

        # E9 loss of MIX communication (glasses go offline mid-task)
        tid = await post(0); await wait()
        await g.evaluate("IntelliGuide.start()"); await wait(300)
        await g.evaluate("IntelliGuide.confirm()"); await wait(300)
        await gctx.set_offline(True)
        lost = await until(lambda: g.evaluate("IntelliGuide.status().agent.connected === false"), 30000)
        await wait(500)
        s9 = await shot("e9-mix-lost")
        paused = await g.evaluate("IntelliGuide.status().pauseReason")
        board_state = await bd.evaluate("MIX.agents['agent-xr-glasses-01'].status.state")
        await gctx.set_offline(False)
        back = await until(lambda: g.evaluate("IntelliGuide.status().agent.connected === true"), 40000)
        await wait(1500)
        k = await task(tid)
        late = [u for u in await bd.evaluate(f"MIX.tasks['{tid}'].updates.filter(u => u.reported_late).map(u => u.event + ':' + (u.reason || ''))")]
        still = await tstate()
        record("E9", "Loss of MIX or machine communication (glasses network dropped mid-task)",
               "task paused (mix_link_lost); MIX shows OFFLINE via last will; on reconnect: checks in again, reports the pause late, does NOT resume by itself",
               f"lost={lost} · glasses paused ({paused}) · MIX saw {board_state} · reconnected={back} · late reports: {late} · glasses still {still}",
               lost and paused == "mix_link_lost" and board_state == "OFFLINE" and back and still == "PAUSED" and any(x.startswith("paused") for x in late), s9)
        await home()

        # E10 authorization expires (MIX stops renewing)
        tid = await post(0); await wait()
        await g.evaluate("IntelliGuide.start()"); await wait(300)
        await bd.click("button[data-act='expire']")
        gone = await until(lambda: g.evaluate("IntelliGuide.status().pauseReason === 'mix_auth_ended'"), 70000)
        await wait(600)
        s10 = await shot("e10-auth-ended")
        await wait(1200)
        st = await bd.evaluate("MIX.agents['agent-xr-glasses-01'].status")
        seq = await bd.evaluate("MIX.log.filter(l => l.m.message_type === 'status').slice(-5).map(l => l.m.state + '(' + l.m.reason + ')')")
        print('      status sequence:', seq)
        again = await until(lambda: g.evaluate("IntelliGuide.status().agent.connected && IntelliGuide.status().agent.state !== 'UNAVAILABLE'"), 60000)
        record("E10", "Authorization expires (MIX stops renewing the lease)",
               "task paused (mix_auth_ended); agent reports UNAVAILABLE/OFFLINE and disconnects; later checks in again for a new authorization; no auto-resume",
               f"paused={gone} · MIX saw {st['state']} ({st['reason']}) · re-authorized later={again} · glasses {await tstate()}",
               gone and st["state"] in ("OFFLINE", "UNAVAILABLE") and again and await tstate() == "PAUSED", s10)
        await home()

        # E11 safety task and unknown program
        t1 = await post(7); t2 = await post(6); await wait()
        r1 = (await task(t1))["responses"][0]; r2 = (await task(t2))["responses"][0]
        record("E11", "Safety-related or unapproved requests (emergency priority; unknown program)",
               "both rejected with reasons; nothing shown", f"{r1[0]} {r1[1]} · {r2[0]} {r2[1]}",
               r1[1] == "SAFETY_TASK" and r2[1] == "UNKNOWN_PROGRAM" and await tstate() == "IDLE")

        # E12 knowledge request
        await bd.fill("#kq", "safety"); await bd.click("#kask"); await wait()
        kr = await bd.evaluate("MIX.knowledge.filter(k => k.message_type === 'knowledge_response').at(-1)")
        record("E12", "Agent provides knowledge when requested (topic 'safety')",
               "knowledge_response listing matching Knowledge Objects with links",
               ", ".join(f"{r['ko_id']} {r['title']}" for r in kr["results"]), any(r["ko_id"] == "KO-XR-04" for r in kr["results"]))

        await bd.screenshot(path=os.path.join(SHOTS, "board-final.png"), full_page=True)
        log = await bd.evaluate("MIX.log")
        json.dump(log, open(os.path.join(SHOTS, "..", "e2e-mix-log.json"), "w"), indent=1)
        json.dump({"run_at": time.strftime("%Y-%m-%d %H:%M:%S"), "broker": BROKER, "namespace": NS, "page_errors": errs, "messages": len(log), "results": results},
                  open(os.path.join(SHOTS, "..", "e2e-results.json"), "w"), indent=2)
        print("page errors:", errs)
        print(f"{sum(r['result'] == 'PASS' for r in results)}/{len(results)} PASS · {len(log)} MIX messages")
        await b.close()

asyncio.run(main())
