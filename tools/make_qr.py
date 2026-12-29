"""Build the printable station QR sheet: qr/index.html + one SVG per station.
Run: pip install segno ; python3 tools/make_qr.py [base_url]
"""
import json, sys, html, os, segno
ROOT = os.path.join(os.path.dirname(__file__), '..')
BASE = (sys.argv[1] if len(sys.argv) > 1 else 'https://intelliguide-trainer.julioosunakelly.workers.dev/').rstrip('/') + '/'
procs = json.load(open(os.path.join(ROOT, 'procedures/index.json')))['procedures']
E = lambda s: html.escape(str(s))
cards = []
for p in procs:
    code = p['station'].split(' · ')[0]
    station = code if code.startswith('S') else 'Desk'
    machine = p['station'].split(' · ')[1] if ' · ' in p['station'] else p['title']
    url = f"{BASE}?procedure={p['id']}&station={station}"
    q = segno.make(url, error='q')
    svg_name = f"qr/{p['id']}.svg"
    q.save(os.path.join(ROOT, svg_name), kind='svg', scale=10, border=2, dark='#000', light='#fff', xmldecl=False)
    svg = open(os.path.join(ROOT, svg_name)).read()
    svg = svg.replace('<svg ', '<svg class="code" role="img" aria-label="QR code for ' + E(p['title']) + '" ', 1)
    cards.append(f'''<section class="card">
  <div class="top"><span class="st">{E(station)}</span><span class="mc">{E(machine)}</span></div>
  {svg}
  <h2>{E(p['title'])}</h2>
  <p class="how"><b>Glasses:</b> IntelliGuide → <b>Scan station QR</b> → look here.<br><b>Phone:</b> point the camera at the code.</p>
  <p class="url">{E(url)}</p>
</section>''')
page = f'''<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>IntelliGuide station QR codes</title>
<style>
@page {{ size: letter; margin: 12mm; }}
* {{ box-sizing: border-box; }}
body {{ margin: 0; font: 14px/1.4 system-ui, -apple-system, Segoe UI, sans-serif; color: #14202e; background: #f6f5f0; }}
header {{ padding: 18px 24px; background: #16263a; color: #fff; border-top: 6px solid #f5b700; }}
header h1 {{ margin: 0; font-size: 20px; }} header p {{ margin: 4px 0 0; color: #c9d3df; }}
header button {{ float: right; font: 600 14px system-ui; padding: 8px 14px; border-radius: 8px; border: 0; background: #f5b700; cursor: pointer; }}
main {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; padding: 20px 24px; max-width: 900px; margin: 0 auto; }}
.card {{ background: #fff; border: 2px solid #16263a; border-radius: 14px; padding: 14px 16px; text-align: center; break-inside: avoid; page-break-inside: avoid; }}
.top {{ display: flex; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 3px solid #f5b700; padding-bottom: 8px; }}
.st {{ font: 800 30px ui-monospace, Menlo, monospace; }}
.mc {{ font-weight: 700; font-size: 15px; text-align: right; }}
.code {{ width: 62mm; height: 62mm; margin: 10px auto 4px; display: block; }}
h2 {{ margin: 4px 0; font-size: 17px; }}
.how {{ margin: 6px 0; font-size: 12.5px; color: #333; }}
.url {{ margin: 6px 0 0; font: 9.5px ui-monospace, Menlo, monospace; color: #666; word-break: break-all; }}
.note {{ max-width: 900px; margin: 0 auto 30px; padding: 0 24px; color: #5d6874; font-size: 13px; }}
@media print {{ header, .note {{ display: none; }} body {{ background: #fff; }} main {{ padding: 0; gap: 10mm; max-width: none; }} .card {{ border-width: 1.5px; }} }}
@media (max-width: 640px) {{ main {{ grid-template-columns: 1fr; }} }}
</style></head><body>
<header><button onclick="print()">Print</button><h1>IntelliGuide · station QR codes</h1><p>Print, cut out, and tape each card at its station at eye level, outside any machine's work area.</p></header>
<main>
{''.join(cards)}
</main>
<p class="note">Each code is a normal link to the IntelliGuide Trainer with the station's training (<code>?procedure=…&amp;station=…</code>), so it also works from a phone camera. Laminate the cards; reprint if the app address changes (<code>python3 tools/make_qr.py &lt;new address&gt;</code>).</p>
</body></html>'''
open(os.path.join(ROOT, 'qr/index.html'), 'w').write(page)
print(len(cards), 'cards ·', BASE)
