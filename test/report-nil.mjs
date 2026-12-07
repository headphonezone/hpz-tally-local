// Offline checks: every read check has its heading ("Nil" when clear), the Service Godown 10/20/30 day counts, closing a Ferrari Video case.   node test/report-nil.mjs
import assert from 'node:assert/strict';
import { attention, sections, reportHtml } from '../lib/overview.mjs';
import * as fvclose from '../lib/fvclose.mjs';

const base = { company: 'Co', from: '2026-04-01', builtAt: '2026-12-05T06:00:00.000Z' };

// Nothing read: no section is listed (a "Nil" would claim a check that never ran is clear).
assert.deepEqual(sections(base), []);
assert.deepEqual(sections({ ...base, fvSales: { unsold: null, note: 'Ferrari Video is not open' } }), [], 'Ferrari Video not open: not Nil');

// Read and clear: listed with 0, but still not "attention".
const clear = { ...base, ewb: { overdue: 0, notInTally: 0, missing: 0, portalCancelledOnly: [], tallyCancelledOnly: [] }, einv: { overdue: 0, missing: 0 },
  sales: { missing: 0, errors: [] }, invoices: { counts: { missing: 0 } }, stock: { checked: true, pending: 0 }, gatewayPending: { missing: 0 },
  serviceGodown: { threshold_days: 10, over_threshold: 0, over20: 0, over30: 0, units: [] }, fvSales: { unsold: 0, noSale: 0, mismatch: 0, list: [] } };
const S = sections(clear);
assert.deepEqual([...new Set(S.map((l) => l.section))], ['E-Way Bill', 'Missing E-Way Bill', 'E-Invoice', 'Missing E-Invoice', 'Missing Sales', 'Missing Invoice Numbers', 'Stock Journal', 'Payment Gateway', 'Service Godown', 'No Sales Transfer Made to HPZ']);
assert.ok(S.every((l) => l.n === 0));
assert.deepEqual(attention(clear), { lines: [], notes: [] });
const html = reportHtml(clear);
for (const h of ['E-Way Bill', 'Missing E-Way Bill', 'E-Invoice', 'Service Godown', 'No Sales Transfer Made to HPZ']) assert.ok(html.includes('>' + h + '<'), h + ' heading is printed');
assert.ok((html.match(/>Nil</g) || []).length === S.length, 'every line says Nil');

// A line with something to do keeps its count; the others in the section say Nil.
const some = sections({ ...clear, ewb: { ...clear.ewb, overdue: 3 } });
assert.deepEqual(some.filter((l) => l.section === 'E-Way Bill').map((l) => l.n), [3, 0, 0, 0]);
assert.deepEqual(attention({ ...clear, ewb: { ...clear.ewb, overdue: 3 } }).lines.map((l) => l.n), [3]);

// Missing Sales that could not be read completely is not called Nil.
assert.ok(!sections({ ...base, sales: { missing: 0, errors: [{ range: 'x', message: 'down' }] } }).length);

// Service Godown: 10 / 20 / 30 days, each unit counted in every band it passes.
const units = [{ ref: 'A', days: 12 }, { ref: 'B', days: 25 }, { ref: 'C', days: 41 }, { ref: 'D', days: 30 }];
const sg = sections({ ...base, serviceGodown: { threshold_days: 10, over_threshold: 4, over20: 3, over30: 1, units } }).filter((l) => l.section === 'Service Godown');
assert.deepEqual(sg.map((l) => [l.label, l.n, l.items?.rows.length]), [
  ['Not moved for more than 10 days', 4, 4], ['Not moved for more than 20 days', 3, 3], ['Not moved for more than 30 days', 1, 1]]);
assert.ok(reportHtml({ ...base, serviceGodown: { threshold_days: 10, over_threshold: 4, over20: 3, over30: 1, units } }).includes('more than 30 days'));
// An older result without the 20/30 counts shows only the 10-day line.
assert.equal(sections({ ...base, serviceGodown: { threshold_days: 10, over_threshold: 2, units } }).length, 1);

// The Close button: the HPZ cases carry keys for it.
const fvList = [{ number: 'P1', date: '20261101', boe: '123456', kind: 'nosale', key: 'FV|P1|20261101' }, { number: 'P2', date: '20261102', boe: '654321', kind: 'mismatch', closest: 'S9', diffs: ['x'], key: 'FV|P2|20261102' }];
const fvLines = sections({ ...base, fvSales: { unsold: 2, noSale: 1, mismatch: 1, list: fvList } });
assert.deepEqual(fvLines.map((l) => l.items.closeKeys), [['FV|P1|20261101'], ['FV|P2|20261102']]);
assert.ok(!sections({ ...base, sales: { missing: 1, errors: [], list: [{ invoice: 'a', order: '', date: '', customer: '' }] } })[0].items.closeKeys, 'Missing Sales has no Close');

// e-Way Bill / e-Invoice lines carry Close keys too (not-dispatched documents and invoices with no document), saying which kind they close.
const g = sections({ ...base, ewb: { overdue: 1, missing: 1, overdueList: [{ key: 'EWB1', voucher: 'V1' }], missingList: [{ key: 'G1', voucher: 'V2' }] },
  einv: { overdue: 1, missing: 1, overdueList: [{ key: 'IRN1', voucher: 'V3' }], missingList: [{ key: 'G2', voucher: 'V4' }] } });
assert.deepEqual(g.map((l) => [l.section, l.items.closeAs, l.items.closeKeys]), [
  ['E-Way Bill', 'ewb:docs', ['EWB1']], ['Missing E-Way Bill', 'ewb:missing', ['G1']], ['E-Invoice', 'einv:docs', ['IRN1']], ['Missing E-Invoice', 'einv:missing', ['G2']]]);
assert.equal(fvLines[0].items.closeAs, 'fv');
// The other e-Way Bill lines (not in Tally, cancelled on one side) have nothing to close.
assert.ok(!sections({ ...base, ewb: { overdue: 0, notInTally: 1, notInTallyList: [{ voucher: 'v' }] } }).find((l) => l.label.startsWith('Not in Tally')).items.closeKeys);

// --- fvclose ---
const fv = { company: 'FV Co', unsold: 2, noSale: 1, mismatch: 1, list: fvList };
assert.equal(fvclose.keyOf('FV Co', 'P1', '20261101'), 'FV Co|P1|20261101');
const left = fvclose.withoutClosed(fv, new Map([['FV|P1|20261101', {}]]));
assert.deepEqual([left.unsold, left.noSale, left.mismatch, left.closed, left.list.length], [1, 0, 1, 1, 1]);
assert.equal(fvclose.withoutClosed(left, new Map([['FV|P2|20261102', true]])).closed, 2, 'closed counts add up');
assert.equal(fvclose.withoutClosed({ unsold: null }, new Map()).unsold, null);

const calls = [];
const fake = (impl) => ({ sb: async (path, opts) => { calls.push([path, opts]); return impl(path, opts); } });
const closed = await fvclose.readClosed('FV Co', fake(() => [{ voucher_number: 'P1', voucher_date: '20261101', closed_by: 'sam', closed_at: 't', note: 'no sale needed' }]));
assert.equal(closed.get('FV Co|P1|20261101').note, 'no sale needed');
assert.ok(calls[0][0].includes('company=eq.FV%20Co'));
assert.deepEqual(await fvclose.closeCase({ company: 'FV Co', number: 'P1', date: '20261101', boe: '123456', who: 'sam', note: '  returned to supplier ' }, fake(() => [])), { already: false });
assert.deepEqual(calls.at(-1)[1].body, { company: 'FV Co', voucher_number: 'P1', voucher_date: '20261101', boe: '123456', closed_by: 'sam', note: 'returned to supplier' });
await assert.rejects(fvclose.closeCase({ company: 'c', number: '1', date: '1', who: 'sam', note: '   ' }, fake(() => [])), /remark/);
assert.deepEqual(await fvclose.closeCase({ company: 'c', number: '1', date: '1', note: 'x' }, fake(() => { throw Object.assign(new Error('dup'), { status: 409 }); })), { already: true });
const noTable = () => { throw Object.assign(new Error('Supabase HTTP 404: {"code":"PGRST205","message":"Could not find the table"}'), { status: 404 }); };
await assert.rejects(fvclose.readClosed('c', fake(noTable)), (e) => e.setup && /not set up/.test(e.message));
await assert.rejects(fvclose.closeCase({ company: 'c', number: '1', date: '1', note: 'x' }, fake(noTable)), (e) => e.setup);
assert.ok(fvclose.SETUP_SQL.includes('unique (company, voucher_number, voucher_date)'));

console.log('report-nil: ok');
