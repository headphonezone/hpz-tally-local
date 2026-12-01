// Offline checks for the Generate Report helpers.   node test/overview.mjs
import assert from 'node:assert/strict';
import { fyBounds, monthLabel, monthsBetween, quarterChunks, monthOfOrder, missingSalesByMonth, latestJournalDates, countByMonth, countByDay } from '../lib/overview.mjs';

assert.deepEqual(fyBounds('2026-11-05'), { from: '2026-04-01', to: '2026-11-05' });
assert.deepEqual(fyBounds('2027-02-10'), { from: '2026-04-01', to: '2027-02-10' });
assert.deepEqual(fyBounds('2026-04-01'), { from: '2026-04-01', to: '2026-04-01' });
assert.equal(monthLabel('2026-04'), 'Apr 2026');
assert.deepEqual(monthsBetween('2026-04-01', '2026-06-30'), ['2026-04', '2026-05', '2026-06']);
assert.deepEqual(monthsBetween('2026-11-01', '2027-02-01'), ['2026-11', '2026-12', '2027-01', '2027-02']);

assert.deepEqual(quarterChunks('2026-04-01', '2026-11-05'), [['2026-04-01', '2026-06-30'], ['2026-07-01', '2026-09-30'], ['2026-10-01', '2026-11-05']]);
assert.deepEqual(quarterChunks('2026-04-01', '2027-03-31').length, 4);
assert.deepEqual(quarterChunks('2026-05-10', '2026-05-12'), [['2026-05-10', '2026-05-12']]);
assert.deepEqual(quarterChunks('2026-12-30', '2027-01-02'), [['2026-12-30', '2026-12-31'], ['2027-01-01', '2027-01-02']]);

assert.equal(monthOfOrder('03-11-2026'), '2026-11');
assert.equal(monthOfOrder('x'), null);

const orders = [
  { invoice: 'A1', date: '01-04-2026' }, { invoice: 'A2', date: '30-04-2026' }, { invoice: 'B1', date: '02-05-2026' },
  { invoice: 'M1', date: '03-05-2026', mumbai: true }, { invoice: 'Z', date: 'bad' },
];
const r = missingSalesByMonth(orders, { isTaken: (i) => i === 'A1', keep: (o) => !o.mumbai, from: '2026-04-01', to: '2026-06-30' });
assert.deepEqual(r.months, [{ month: '2026-04', orders: 2, missing: 1 }, { month: '2026-05', orders: 1, missing: 1 }, { month: '2026-06', orders: 0, missing: 0 }]);
assert.equal(r.undated, 1);

const j = (no, date, ledgers, extra = {}) => ({ no, date, cancelled: false, optional: false, lines: ledgers.map((ledger) => ({ ledger })), ...extra });
const last = latestJournalDates([
  j('1', '20261101', ['COD Sales', 'a@b.com']), j('2', '20261103', ['COD Sales', 'c@d.com']), j('3', '20261104', ['COD Sales'], { cancelled: true }),
  j('4', '20261102', ['cashfree receivable', 'x']), j('5', '20261105', ['Razorpay Payment Receivable'], { optional: true }), j('6', '20261105', ['Other']),
], { cod: ['COD Sales', 'DTDC EXPRESS Receivable'], cashfree: ['Cashfree Receivable'], razorpay: ['Razorpay Payment Receivable'], delhivery: ['Delhivery COD Receivable'] });
assert.deepEqual(last.cod, { date: '20261103', number: '2', optional: false, count: 2 });
assert.equal(last.cashfree.date, '20261102');
assert.equal(last.razorpay.optional, true);
assert.equal(last.delhivery, null);

const c = countByMonth([{ d: '2026-04-03' }, { d: '2026-04-30' }, { d: '2026-06-01' }, { d: '2025-01-01' }], (x) => x.d, '2026-04-01', '2026-06-30');
assert.deepEqual(c, [{ month: '2026-04', count: 2 }, { month: '2026-05', count: 0 }, { month: '2026-06', count: 1 }]);
assert.deepEqual(countByDay([{ d: '2026-11-03' }, { d: '2026-11-03' }, { d: '2026-11-05' }, { d: '2026-10-01' }], (x) => x.d, '2026-11-02', '2026-11-05'),
  [{ date: '2026-11-02', count: 0 }, { date: '2026-11-03', count: 2 }, { date: '2026-11-04', count: 0 }, { date: '2026-11-05', count: 1 }]);

// What needs attention: only sections with something to do; failures to read are never silent; an all-clear says so.
import { reportHtml, attention } from '../lib/overview.mjs';
const clear = { company: 'Co', from: '2026-04-01', builtAt: '2026-11-05T06:00:00.000Z', errors: {},
  ewb: { overdue: 0, notClosed: 3, warnings: [] }, einv: { overdue: 0, notClosed: 0, warnings: [] }, sales: { missing: 0, errors: [] }, invoices: { counts: { missing: 0 } },
  stock: { checked: true, pending: 0 }, gatewayPending: { missing: 0 } };
assert.deepEqual(attention(clear), { lines: [], notes: [] }, 'open but not overdue is not attention');
const clearHtml = reportHtml(clear);
assert.ok(clearHtml.startsWith('<div style="font-family:') && clearHtml.includes('Nothing needs attention'));
assert.ok(!clearHtml.includes('Missing sales') && !clearHtml.includes('Count'));

const R = { ...clear, errors: { stock: 'x' }, ewb: { overdue: 2, notClosed: 7, warnings: ['Supabase: down'] },
  sales: { missing: 12, errors: [{ range: 'a to b', message: 'timeout' }] }, invoices: { counts: { missing: 1 }, note: 'lookups failed for 2' },
  stock: { checked: false, pending: null, note: 'RMS down' }, gatewayPending: { missing: 9 } };
const A = attention(R);
assert.deepEqual(A.lines.map((l) => [l.section, l.n]), [['E-Way Bill', 2], ['Missing Sales', 12], ['Missing Invoice Numbers', 1], ['Payment Gateway', 9]]);
assert.deepEqual(A.notes, ['Could not read Stock Journals: x', 'Supabase: down', 'Missing sales is incomplete — Unicommerce failed for: a to b (timeout)', 'lookups failed for 2', 'Stock Journals could not be checked against Tally: RMS down']);
const html = reportHtml(R);
for (const x of ['E-Way Bill', 'Not dispatched / not cancelled', 'Missing Sales', 'Unicommerce orders not in Tally', 'Payment Gateway', 'Journals not posted in Tally', 'Supabase: down']) assert.ok(html.includes(x), x);
for (const x of ['e-Invoice', 'Stock Journals not posted', 'Nothing needs attention', 'COD', 'yesterday', 'undefined']) assert.ok(!html.includes(x), 'should be absent: ' + x);
assert.deepEqual(attention({ company: 'Co', from: '2026-04-01', builtAt: '2026-11-05T06:00:00.000Z' }), { lines: [], notes: [] }, 'an empty report does not throw');
console.log('overview: ok');

// FV: BOEs with no sale to HPZ is one more heading; "FV not open" is a note, not silence.
assert.deepEqual(attention({ ...clear, fvSales: { unsold: 3 } }).lines, [{ section: 'No Sales Transfer Made to HPZ', label: 'No sale made to Headphone Zone', n: 3 }]);   // older result without kinds: all "no sale"
assert.deepEqual(attention({ ...clear, fvSales: { unsold: 5, noSale: 2, mismatch: 3 } }).lines.map((l) => [l.label, l.n]),
  [['No sale made to Headphone Zone', 2], ['Sale made, but items / quantities do not match the purchase', 3]]);
assert.deepEqual(attention({ ...clear, fvSales: { unsold: 0 } }), { lines: [], notes: [] });
assert.deepEqual(attention({ ...clear, fvSales: { unsold: null, note: 'Ferrari Video is not open in Tally' } }).notes, ['Ferrari Video is not open in Tally']);

// The last two working days (no Sundays): Saturday 28 Nov -> 26, 27; Monday -> Friday and Saturday; Sunday -> Friday and Saturday.
import { lastWorkingDays, windowText, isoOfOrder } from '../lib/overview.mjs';
assert.deepEqual(lastWorkingDays('2026-11-28'), ['2026-11-26', '2026-11-27']);
assert.deepEqual(lastWorkingDays('2026-11-30'), ['2026-11-27', '2026-11-28']);
assert.deepEqual(lastWorkingDays('2026-11-29'), ['2026-11-27', '2026-11-28']);
assert.deepEqual(lastWorkingDays('2026-12-01'), ['2026-11-28', '2026-11-30']);
assert.deepEqual(lastWorkingDays('2026-12-02'), ['2026-11-30', '2026-12-01']);
assert.equal(windowText({ days: ['2026-11-26', '2026-11-27'] }), '26–27 Nov');
assert.equal(windowText({ days: ['2026-11-30', '2026-12-01'] }), '30 Nov – 1 Dec');
assert.equal(isoOfOrder('27-11-2026 10:00'), '2026-11-27'); assert.equal(isoOfOrder('x'), '');
const win = attention({ ...clear, window: { days: ['2026-11-26', '2026-11-27'] }, sales: { missing: 4, errors: [] }, stock: { checked: true, pending: 2 }, invoices: { counts: { missing: 1 } } });
assert.deepEqual(win.lines.map((l) => l.label), ['Unicommerce orders not in Tally (26–27 Nov)', 'Invoice numbers missing (26–27 Nov)', 'Not posted in Tally (26–27 Nov)']);

// Missing invoice numbers: with a window only the gaps that can fall on those days are kept (a gap lies between the voucher before and after it).
import { analyze } from '../lib/missing.mjs';
const v = (no, date) => ({ no, date, type: 'Sales', cancelled: false });
const base = { from: '2026-11-20', to: '2026-11-28', vouchers: [v('HPZ2627-00001', '20261124'), v('HPZ2627-00003', '20261124'), v('HPZ2627-00004', '20261126'), v('HPZ2627-00006', '20261126'), v('HPZ2627-00007', '20261127'), v('HPZ2627-00009', '20261127')] };
const all = await analyze(base, {});
assert.deepEqual(all.rows.map((r) => r.id), ['HPZ2627-00002', 'HPZ2627-00005', 'HPZ2627-00008']);
const some = await analyze(base, { window: { from: '20261126', to: '20261127' } });
assert.deepEqual(some.rows.map((r) => r.id), ['HPZ2627-00005', 'HPZ2627-00008']);   // 00002 is between two 24 Nov vouchers
console.log('overview window: ok');

// Picking & Packing section: the day (Monday -> Saturday), only the hours anyone worked, target colouring, errors shown, in the PDF too.
import { packingHtml, packingDay } from '../lib/overview.mjs';
assert.equal(packingDay('2026-11-28'), '2026-11-27'); assert.equal(packingDay('2026-11-30'), '2026-11-28'); assert.equal(packingDay('2026-12-01'), '2026-11-30');
const P = { label: 'Sat 28 Nov 2026', slots: ['Before 9:30', '09:30-10:30', '10:30-11:30'], totals: { packed: 50, picked: 70, packers: 2, pickers: 1, both: 1, atTarget: 1 },
  people: [{ name: 'Ponni', role: 'Pack + Pick', packed: 40, picked: 70, total: 110, hours: 2, avg: 55, target: 40, pk: { '09:30-10:30': 40 }, kk: { '09:30-10:30': 30, '10:30-11:30': 40 } },
    { name: 'Rani', role: 'Pack only', packed: 10, picked: 0, total: 10, hours: 1, avg: 10, target: 35, pk: { '09:30-10:30': 10 }, kk: {} }],
  cameras: [{ camera: 'Camera 1', floor: 'First Floor', total: 50, hours: { '09:30-10:30': 50 } }, { camera: 'Camera 8', floor: '2nd Floor', total: 0, hours: {} }], errors: ['Live sheet: boom'] };
const ph = packingHtml(P);
assert.ok(ph.includes('Picking &amp; Packing — Sat 28 Nov 2026') && ph.includes('Ponni') && ph.includes('Camera 8') && ph.includes('Live sheet: boom'));
assert.ok(!ph.includes('Before 9:30') && ph.includes('09:30-10:30') && ph.includes('10:30-11:30'), 'an hour nobody worked is left out');
assert.ok(!ph.includes('Packed + Picked'), 'the combined table is not in the report');
assert.equal(packingHtml(null), '');
assert.ok(reportHtml({ ...clear, packing: P }).includes('Camera scans per hour'));
assert.deepEqual(attention({ ...clear, packing: { note: 'not set up' } }).notes, ['not set up']);
console.log('overview packing: ok');

// Unicommerce lookups that time out are retried before anything is reported.
import { lookupUnicommerce } from '../lib/missing.mjs';
const tries = {};
const flaky = async (id) => { tries[id] = (tries[id] || 0) + 1; if (id === 'A' && tries[id] < 2) throw new Error('timeout'); if (id === 'B') throw new Error('timeout'); return { found: true, orderStatus: 'X', packageStatus: 'Y' }; };
const note = await lookupUnicommerce(['A', 'B', 'C'], null, null, { lookup: flaky, configured: () => true, pause: 0 });
assert.equal(tries.A, 2, 'A failed once and succeeded on the retry'); assert.equal(tries.B, 3, 'B: first pass + two retries');
assert.ok(note.startsWith('1 of 3 Unicommerce lookups still failed after retrying'), note);
assert.equal(await lookupUnicommerce(['D', 'E'], null, null, { lookup: async () => ({ found: false }), configured: () => true, pause: 0 }), '');
console.log('uc retry: ok');

// Missing e-Way Bill / e-Invoice lines, and the items behind every count (screen only: the PDF keeps the counts).
const ibase = { ...clear, window: { days: ['2026-11-26', '2026-11-27'] } };
const withItems = attention({
  ...ibase,
  ewb: { overdue: 1, missing: 2, overdueList: [{ voucher: 'INV-1', date: '20261125', party: 'Ravi', doc: '5820 9037 8727', deadline: '2026-11-26T10:00:00.000Z' }],
    missingList: [{ voucher: 'INV-2', date: '20261126', party: 'Anu', value: 125000, reason: 'value 125,000 > 50,000, no e-Way Bill' }, { voucher: 'INV-3', date: '20261126', party: 'Bala', value: 80000, reason: 'no e-Way Bill' }] },
  einv: { overdue: 0, missing: 1, missingList: [{ voucher: 'INV-4', date: '20261127', party: 'Cee', value: 5000, reason: 'registered customer, no IRN' }] },
  sales: { missing: 1, errors: [], list: [{ invoice: 'HPZ-9', order: 'SO-1', date: '26-11-2026', customer: 'Dev' }] },
  invoices: { counts: { missing: 1 }, list: [{ id: 'HPZPL2627-218043', date: '20261126' }] },
  stock: { checked: true, pending: 1, list: [{ reference: 'RET72', item: 'KZ - ZS10', qty: 2 }] },
  gatewayPending: { missing: 1, list: [{ ref: '#100890', kind: 'payment', date: '2026-11-26', amount: 1499.5 }] },
  serviceGodown: { threshold_days: 10, over_threshold: 1, units: [{ ref: 'WCID5', rma_number: 'RMA1', return_type: 'WCID', product_name: 'FiiO - K3', days: 41 }] },
  fvSales: { unsold: 2, noSale: 1, mismatch: 1, list: [{ number: '56', date: '20260702', boe: '2265555', kind: 'nosale', closest: '', diffs: [] },
    { number: '9', date: '20260428', boe: '8790590', kind: 'mismatch', closest: 'FVC/26-27/0012', diffs: ['Topping - A900: bought 2, sale has 1'] }] },
});
assert.deepEqual(withItems.lines.map((l) => [l.section, l.n]), [['E-Way Bill', 1], ['Missing E-Way Bill', 2], ['Missing E-Invoice', 1], ['Missing Sales', 1], ['Missing Invoice Numbers', 1],
  ['Stock Journal', 1], ['Payment Gateway', 1], ['Service Godown', 1], ['No Sales Transfer Made to HPZ', 1], ['No Sales Transfer Made to HPZ', 1]]);
assert.deepEqual(withItems.lines.at(-2).items.rows, [['56', '2 Jul 2026', '2265555']]);
assert.deepEqual(withItems.lines.at(-1).items.rows, [['9', '28 Apr 2026', '8790590', 'FVC/26-27/0012', 'Topping - A900: bought 2, sale has 1']]);
const L = (sec) => withItems.lines.find((l) => l.section === sec).items;
assert.deepEqual(L('Missing E-Way Bill').head, ['Invoice', 'Date', 'Party', 'Value', 'Why']);
assert.deepEqual(L('Missing E-Way Bill').rows[0], ['INV-2', '26 Nov 2026', 'Anu', '1,25,000', 'value 125,000 > 50,000, no e-Way Bill']);
assert.equal(L('E-Way Bill').rows[0][3], '5820 9037 8727'); assert.equal(L('Missing Invoice Numbers').rows[0][1], '26 Nov 2026');
assert.deepEqual(L('Service Godown').rows[0], ['WCID5', 'RMA1', 'WCID', 'FiiO - K3', '41']); assert.deepEqual(L('Payment Gateway').rows[0], ['#100890', 'payment', '26 Nov 2026', '1,499.5']);
// no lists -> counts only (nothing breaks); more than 300 -> capped, with the rest counted
assert.ok(!('items' in attention({ ...ibase, ewb: { overdue: 3, missing: 0 } }).lines[0]));
const many = attention({ ...ibase, sales: { missing: 400, errors: [], list: Array.from({ length: 400 }, (_, i) => ({ invoice: 'I' + i, order: '', date: '', customer: '' })) } }).lines[0].items;
assert.equal(many.rows.length, 300); assert.equal(many.more, 100);
// The PDF is unchanged: the lines show as counts only, no item cells.
const pdf = reportHtml({ ...ibase, builtAt: '2026-11-28T06:00:00.000Z', ewb: { overdue: 1, missing: 2, overdueList: [{ voucher: 'INV-1', party: 'Ravi' }], missingList: [{ voucher: 'INV-2', party: 'Anu', reason: 'no e-Way Bill' }] } });
assert.ok(pdf.includes('Missing E-Way Bill') && pdf.includes('Invoices with no e-Way Bill') && !pdf.includes('INV-2') && !pdf.includes('Ravi'));
console.log('overview items: ok');

// E-Way Bill: Overdue and (on the GST portal) Not in Tally, one heading, two counts; the PDF shares the heading, the items stay on the screen.
const nit = { ...ibase, ewb: { overdue: 2, notInTally: 3, overdueList: [{ voucher: 'INV-1', date: '20261125', party: 'Ravi', doc: '1111', deadline: '2026-11-26T10:00:00.000Z' }],
  notInTallyList: [{ voucher: 'INV-9', date: '2026-11-28', doc: '552113530148', deadline: '2026-11-29T06:15:00.000Z', checkedAt: '2026-11-30T06:40:58.328Z', status: 'overdue' }] }, einv: { overdue: 1 } };
const nl = attention(nit).lines;
assert.deepEqual(nl.map((l) => [l.section, l.label, l.n]), [['E-Way Bill', 'Not dispatched / not cancelled', 2], ['E-Way Bill', 'Not in Tally (on the GST portal)', 3], ['E-Invoice', 'Not dispatched / not cancelled', 1]]);
assert.deepEqual(nl[1].items.head, ['Invoice', 'Invoice date', 'e-Way Bill', 'Status', 'Deadline', 'Portal checked']);
assert.equal(nl[1].items.rows[0][0], 'INV-9'); assert.equal(nl[1].items.rows[0][2], '552113530148');
assert.ok(!('items' in attention({ ...ibase, ewb: { overdue: 0, notInTally: 4 } }).lines[0]) && attention({ ...ibase, ewb: { overdue: 0, notInTally: 4 } }).lines[0].n === 4, 'a count with no list still shows');
const nhtml = reportHtml({ ...nit, builtAt: '2026-11-30T06:00:00.000Z' });
assert.equal((nhtml.match(/>E-Way Bill</g) || []).length, 1, 'one heading for both E-Way Bill lines');
assert.ok(nhtml.includes('Not in Tally (on the GST portal)') && nhtml.includes('>Not dispatched / not cancelled<') && !nhtml.includes('INV-9'), 'PDF: counts only');
console.log('overview not-in-tally: ok');

// The dashboard's Combined report also has Packing-only and Picking-only pages: both come in the report, per person per hour.
const phtml = packingHtml(P);
assert.ok(phtml.includes('>Packing only<') && phtml.includes('>Picking only<'));
const pkPart = phtml.slice(phtml.indexOf('>Packing only<'), phtml.indexOf('>Picking only<')), kkPart = phtml.slice(phtml.indexOf('>Picking only<'), phtml.indexOf('Camera scans per hour'));
assert.ok(pkPart.includes('Ponni') && pkPart.includes('Rani'), 'both packed');
assert.ok(kkPart.includes('Ponni') && !kkPart.includes('Rani'), 'only Ponni picked');
assert.ok(pkPart.includes('color:#1e8449">40.0') && !pkPart.includes('color:#1e8449">10.0'), 'packing target is 35: 40/h green, 10/h not');
assert.ok(!kkPart.includes('color:#1e8449'), 'picking target is 70: Ponni picked 70 over 2 hours = 35/h, not green');
assert.ok(pkPart.indexOf('Ponni') < pkPart.indexOf('Rani'), 'sorted by most packed first');
console.log('overview pack/pick split: ok');

// e-Way Bill cancelled on one side only (portal vs Tally), under the E-Way Bill heading.
const side = attention({ ...ibase, ewb: { overdue: 0,
  portalCancelledOnly: [{ voucher: 'INV-1', date: '20261128', party: 'Ravi', doc: '1111', note: 'cancelled on the e-Way Bill portal' }],
  tallyCancelledOnly: [{ voucher: 'HPZPL2627-221409', date: '2026-11-28', party: '', doc: '552113530148', note: 'invoice cancelled in Tally — this e-Way Bill is still active on the GST portal: cancel it there too' }, { voucher: 'INV-2', date: '2026-11-27', party: 'Anu', doc: '2222', note: 'e-Way Bill cancelled in Tally' }] } });
assert.deepEqual(side.lines.map((l) => [l.section, l.label, l.n]), [['E-Way Bill', 'Cancelled on the portal, not cancelled in Tally', 1], ['E-Way Bill', 'Cancelled in Tally, not cancelled on the portal', 2]]);
assert.deepEqual(side.lines[1].items.head, ['Invoice', 'Date', 'Party', 'e-Way Bill', 'Note']); assert.equal(side.lines[1].items.rows[0][0], 'HPZPL2627-221409');
assert.deepEqual(attention({ ...ibase, ewb: { overdue: 0, portalCancelledOnly: [], tallyCancelledOnly: [] } }).lines, [], 'nothing on either side: no line');
assert.ok(!attention({ ...ibase, einv: { overdue: 0, portalCancelledOnly: [{ voucher: 'x' }] } }).lines.length, 'e-Invoice has no portal side');
console.log('overview cancel sides: ok');
