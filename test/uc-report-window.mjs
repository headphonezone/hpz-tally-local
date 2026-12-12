// Offline checks: a Unicommerce Sales list is asked for up to today and cut back to the days picked, so an invoice Unicommerce
// changed after its own date (HPZPL2627-222686, dated 30-11-2026, only in reports ending on or after 8 Dec) is not missed.
//   node test/uc-report-window.mjs
import assert from 'node:assert/strict';
import { reportWindow, ordersInDays } from '../lib/ucsales.mjs';

assert.deepEqual(reportWindow('2026-11-30', '2026-11-30', '2026-12-12'), { from: '2026-11-30', to: '2026-12-12' });
assert.deepEqual(reportWindow('2026-12-12', '2026-12-12', '2026-12-12'), { from: '2026-12-12', to: '2026-12-12' });   // today: unchanged
assert.deepEqual(reportWindow('2026-12-01', '2026-12-20', '2026-12-12'), { from: '2026-12-01', to: '2026-12-20' });   // never shortened
// Unicommerce allows at most 3 months: an old day is asked for 89 days on, not up to today
assert.deepEqual(reportWindow('2026-10-15', '2026-10-15', '2027-02-01'), { from: '2026-10-15', to: '2027-01-12' });
assert.deepEqual(reportWindow('2026-09-14', '2026-09-14', '2026-12-12'), { from: '2026-09-14', to: '2026-12-12' });   // exactly 89 days: up to today
assert.deepEqual(reportWindow('2026-04-01', '2026-04-30', '2026-12-12'), { from: '2026-04-01', to: '2026-06-29' });
assert.deepEqual(reportWindow('2026-04-01', '2026-07-15', '2026-12-12'), { from: '2026-04-01', to: '2026-07-15' });   // a longer pick is left as picked

const o = (invoice, date) => ({ invoice, date });
const report = [o('A', '29-11-2026'), o('HPZPL2627-222686', '30-11-2026'), o('B', '30-11-2026'), o('C', '01-12-2026'), o('D', '08-12-2026'), o('E', '')];
assert.deepEqual(ordersInDays(report, '2026-11-30', '2026-11-30').map((x) => x.invoice), ['HPZPL2627-222686', 'B', 'E']);
assert.deepEqual(ordersInDays(report, '2026-11-01', '2026-12-05').map((x) => x.invoice), ['A', 'HPZPL2627-222686', 'B', 'C', 'E']);
assert.deepEqual(ordersInDays(report, '2026-12-08', '2026-12-08').map((x) => x.invoice), ['D', 'E']);

console.log('uc-report-window: ok');
