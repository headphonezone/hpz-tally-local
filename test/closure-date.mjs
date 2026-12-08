// Offline checks: a Material Out is never dated before its Material In; a swapped day/month is put right.
//   node test/closure-date.mjs
import assert from 'node:assert/strict';
import { swapDayMonth, checkClosureDate } from '../lib/closuredate.mjs';
import { buildReport } from '../lib/report.mjs';
import { toTallyDate } from '../lib/feed.mjs';

// swap: 12 May -> 5 Dec; a day above 12 was never a month; 3 Mar has nothing to swap
assert.equal(swapDayMonth('20260512'), '20261205');
assert.equal(swapDayMonth('20260712'), '20261207');
assert.equal(swapDayMonth('20260503'), '20260305');
assert.equal(swapDayMonth('20260513'), null);
assert.equal(swapDayMonth('20260303'), null);

const TODAY = '20261208';
// fine as it is
assert.equal(checkClosureDate('20261205', '20261203', TODAY), null);
assert.equal(checkClosureDate('20261203', '20261203', TODAY), null);
// swapped: 12 May is before the Material In of 3 Dec, 5 Dec fits
const fx = checkClosureDate('20260512', '20261203', TODAY);
assert.equal(fx.date, '20261205'); assert.equal(fx.from, '20260512'); assert.match(fx.why, /12-May-2026.*3-Dec-2026.*5-Dec-2026/);
// swap lands before the Material In, or in the future, or cannot swap: held back with the reason
assert.match(checkClosureDate('20260512', '20261206', TODAY).blocked, /12-May-2026 is before the Material In \(6-Dec-2026\) and 5-Dec-2026 does not fit/);
assert.equal(checkClosureDate('20260312', '20261203', TODAY).date, '20261203');                  // 12 Mar -> 3 Dec: the Material In day itself fits
assert.match(checkClosureDate('20261108', '20261203', TODAY).blocked, /8-Nov-2026 is before the Material In \(3-Dec-2026\) and 11-Aug-2026 does not fit/);
assert.match(checkClosureDate('20260511', '20261203', '20261110').blocked, /does not fit/);       // 5 Nov... swap would be 5 Nov < MI
assert.match(checkClosureDate('20260520', '20261203', TODAY).blocked, /correct the date in the sheet/);
assert.equal(checkClosureDate('', '20261203', TODAY), null);

// the report: sheet rows by WCID; wide read finds the swapped one
const sheetRow = (WCID, RDATE) => ({ WCID, SRC: 'REPAIR', RDATE, tallyDate: toTallyDate(RDATE), EMAIL: `${WCID}@x.com`, NAME: WCID, PROD: 'p' });
const FROM = '20261201', TO = '20261208';
const wide = [sheetRow('IN1', '5-Dec-2026'), sheetRow('SW1', '12-May-2026'), sheetRow('SW2', '12-May-2026'), sheetRow('OLD1', '20-May-2026'), sheetRow('NOMI', '12-Jun-2026'), sheetRow('DONE1', '12-May-2026')];
const feed = async (book, { from, to }) => (from === FROM ? wide.filter((r) => r.tallyDate >= from && r.tallyDate <= to) : wide);
const mi = (n, date) => ({ voucherNumber: n, date, party: `${n}@x.com`, narration: 'n', inventoryIn: [{ stockItem: 'Item A', actualQty: '1.0 Nos', godown: 'Service Godown', batchName: 'Primary Batch' }] });
const tally = {
  activeCompany: async () => 'Co',
  vouchersOfType: async () => [mi('IN1', '20261203'), mi('SW1', '20261203'), mi('SW2', '20261207'), mi('OLD1', '20261203'), mi('DONE1', '20261203')],
  voucherNumbersOfType: async (t) => (t === 'Material In' ? ['IN1', 'SW1', 'SW2', 'OLD1', 'DONE1'] : ['DONE1_MO']),
};
const rep = await buildReport({ book: 'live', from: FROM, to: TO, today: TODAY }, tally, feed);
const by = Object.fromEntries(rep.rows.map((r) => [r.wcid, r]));
assert.equal(by.IN1.status, 'ready'); assert.equal(by.IN1.tallyDate, '20261205'); assert.equal(by.IN1.dateFixed, undefined);
assert.equal(by.SW1.status, 'ready'); assert.equal(by.SW1.tallyDate, '20261205'); assert.deepEqual(by.SW1.dateFixed, { from: '20260512', to: '20261205' });
assert.equal(by.SW1.sheetDate, '12-May-2026'); assert.match(by.SW1.reason, /posted as 5-Dec-2026/);
assert.equal(by.SW2, undefined);                  // swap gives 5 Dec but the Material In is 7 Dec: not a December row, left out of the list
assert.equal(by.OLD1, undefined);                 // 20 May cannot be a swap
assert.equal(by.NOMI, undefined);                 // swap candidate with no Material In
assert.equal(by.DONE1, undefined);                // swap candidate that already has its Material Out
assert.equal(rep.counts.ready, 2); assert.equal(rep.counts.blocked, 0);

// a row inside the window dated before its Material In that cannot be a swap is blocked, not posted
const wide2 = [sheetRow('BAD1', '20-Dec-2026')];
const rep2 = await buildReport({ book: 'live', from: '20261201', to: '20261231', today: '20261231' },
  { ...tally, vouchersOfType: async () => [mi('BAD1', '20261225')], voucherNumbersOfType: async () => [] }, async () => wide2);
assert.equal(rep2.rows[0].status, 'blocked'); assert.match(rep2.rows[0].reason, /20-Dec-2026 is before the Material In \(25-Dec-2026\)/);

// a failing wide read does not fail the report
const rep3 = await buildReport({ book: 'live', from: FROM, to: TO, today: TODAY }, tally, async (b, { from }) => { if (from !== FROM) throw new Error('feed down'); return wide.filter((r) => r.tallyDate >= FROM && r.tallyDate <= TO); });
assert.match(rep3.dateNote, /feed down/); assert.equal(rep3.rows.length, 1);
console.log('closure-date: ok');
