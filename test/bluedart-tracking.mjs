// BlueDart's own tracking decides "dispatched" when the manifest has nothing.   node test/bluedart-tracking.mjs
import assert from 'node:assert/strict';
import { pickDispatch } from '../lib/bluedart.mjs';
const ev = (awb, code, date, time) => ({ awb, code, date, time });
const m = pickDispatch([
  ev('A', '030', '28-11-2026', '1508'),                       // booked: not a dispatch
  ev('A', '501', '28-11-2026', '1834'),                       // out for pickup: not a dispatch
  ev('A', '015', '29-11-2026', '1416'),                       // PICK UP SCAN ON FIELD -> dispatched
  ev('A', '001', '29-11-2026', '1504'),                       // inscan later: ignored, the pickup scan wins
  ev('B', '001', '29-11-2026', '0930'), ev('B', '001', '29-11-2026', '0910'),   // only inscans: the earliest
  ev('C', '015', '30-11-2026', '0756'), ev('C', '015', '29-11-2026', '1830'),   // two pickup scans: the earliest
  ev('D', '015', 'bad', '1200'), ev('E', '015', '29-11-2026', 'xx'),            // unreadable: skipped
  ev('F', '003', '29-11-2026', '1751'),                                         // outscan only: not enough
]);
assert.equal(m.get('A').toISOString(), '2026-11-29T08:46:00.000Z', '14:16 IST = 08:46 UTC');
assert.equal(m.get('B').toISOString(), '2026-11-29T03:40:00.000Z');
assert.equal(m.get('C').toISOString(), '2026-11-29T13:00:00.000Z');
assert.deepEqual([...m.keys()].sort(), ['A', 'B', 'C']);
assert.equal(pickDispatch([ev('G', '015', '05-12-2026', '930')]).get('G').toISOString(), '2026-12-05T04:00:00.000Z', 'a 3-digit time is padded');
console.log('bluedart-tracking: ok');
