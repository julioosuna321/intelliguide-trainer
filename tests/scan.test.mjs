// Station QR code parsing (v2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStationCode } from '../src/scan.js';

const ids = ['g0-preuse', 's2-conveyor', 's1-xarm850', 's5-laser'];
const base = 'https://intelliguide-trainer.julioosunakelly.workers.dev/';

test('Q01 station link opens the matching training and station', () => {
  assert.deepEqual(parseStationCode(`${base}?procedure=s1-xarm850&station=S1`, ids), { procedureId: 's1-xarm850', station: 'S1' });
});
test('Q02 short forms work; station is inferred from the procedure id', () => {
  assert.deepEqual(parseStationCode('intelliguide:s5-laser', ids), { procedureId: 's5-laser', station: 'S5' });
  assert.deepEqual(parseStationCode('g0-preuse', ids), { procedureId: 'g0-preuse', station: 'Desk' });
  assert.deepEqual(parseStationCode(`${base}?procedure=s2-conveyor`, ids), { procedureId: 's2-conveyor', station: 'S2' });
});
test('Q03 anything else is rejected: other sites, unknown trainings, junk', () => {
  for (const t of ['https://example.com/', `${base}?procedure=s9-robot-dance`, 'hello world', '', null, `${base}`])
    assert.equal(parseStationCode(t, ids), null, String(t));
});
