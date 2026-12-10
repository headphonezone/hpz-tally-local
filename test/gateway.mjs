// node test/gateway.mjs — the Payment Gateway match and journal rows on made-up reports (no Shopify, no Tally).
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { keyOf as keyOfT, scanWindows as scanWindowsT } from '../lib/billref.mjs';
import * as gw from '../lib/gateway.mjs';
import { indexOrders, normaliseOrder } from '../lib/shopify.mjs';

const book = async (rows) => {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('r');
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
};
const order = (name, email, total, paymentId, extra = []) => normaliseOrder({
  id: name, name, createdAt: '2026-10-20T10:00:00Z', email, currentTotalPriceSet: { shopMoney: { amount: String(total) } },
  transactions: [{ id: 't' + name, kind: 'SALE', status: 'SUCCESS', gateway: 'razorpay', paymentId, amountSet: { shopMoney: { amount: String(total) } } }, ...extra],
});
const orders = [
  order('#1001', 'a@x.com', 1000, 'pay_A'),
  order('#1002', 'b@x.com', 2500.5, 'pay_B'),
  order('#1003', 'dup@x.com', 700, 'pay_C'),
  order('#1004', 'dup@x.com', 700, 'pay_D'),
  order('#1005', 'solo@x.com', 300, 'pay_E'),
];
const idx = indexOrders(orders);

// --- Razorpay: summary lines above the header, a refund, an on-demand settlement, an unknown receipt, an amount mismatch
const rpHead = ['transaction_entity', 'order_receipt', 'settled_at', 'credit', 'debit', 'amount', 'fee (exclusive tax)', 'tax'];
const rp = await gw.parseFile('razorpay', await book([
  ['Settlement report'], ['Generated', '29/10/2026'], [],
  rpHead,
  ['payment', 'pay_A', '2026-10-27 10:00:00', 1000, 0, 1000, 20, 3.6],
  ['payment', 'pay_B', '28/10/2026', 2500.5, 0, 2500.5, 50, 9],
  ['refund', 'pay_A', new Date('2026-10-28T00:00:00Z'), 0, 400, 400, 0, 0],
  ['settlement.ondemand', '', '2026-10-28', 0, 5000, 5000, 10, 1.8],
  ['payment', 'pay_ZZZ', '2026-10-28', 900, 0, 900, 18, 3.24],
  ['payment', 'pay_E', '2026-10-28', 300, 0, 300, 6, 1.08],
]), 'rp.xlsx');
assert.equal(rp.rows.length, 5, 'on-demand settlement row left out of the journal');
assert.equal(rp.rows[2].kind, 'refund');
assert.equal(rp.rows[1].date, '2026-10-28', 'dd/mm/yyyy text is read as 28 Oct');
assert.equal(rp.commission, 122.72, 'commission = fee + tax over EVERY row, on-demand included');
assert.equal(rp.commissionDate, '2026-10-28');
const m = gw.match(rp, idx);
assert.deepEqual(m.map((r) => r.status), ['matched', 'matched', 'matched', 'unmatched', 'matched']);
assert.equal(m[0].orderNumber, '1001'); assert.equal(m[0].email, 'a@x.com');
assert.match(m[3].problem, /no Shopify payment/);
const mm = gw.match({ ...rp, rows: [{ ...rp.rows[0], amount: 999 }] }, idx);
assert.equal(mm[0].status, 'review'); assert.match(mm[0].problem, /Shopify payment is ₹1000/);
const jr = gw.journalRows('razorpay', m);
assert.deepEqual(jr[0], ['2026-10-27', 'a@x.com', 'Razorpay Payment Receivable', '1001', 1000, 'pay_A']);
assert.equal(jr.at(-1)[1], 'Razorpay Payment Receivable', 'refunds sort last');
assert.deepEqual(jr.at(-1).slice(2, 5), ['a@x.com', '1001', 400]);
assert.deepEqual(jr.find((r) => r[5] === 'pay_ZZZ').slice(1, 4), ['N/A', 'Razorpay Payment Receivable', 'N/A'], 'unmatched rows keep the old N/A form');
assert.deepEqual(gw.taxRows('razorpay', rp), [
  ['2026-10-27', 'Razorpay Payment Receivable', 'Razorpay Commission Paid', '', 23.6, ''],
  ['2026-10-28', 'Razorpay Payment Receivable', 'Razorpay Commission Paid', '', 99.12, ''],
], 'one commission journal per settlement day (23.60 + 99.12 = 122.72)');
assert.equal(rp.commission, 122.72);
assert.deepEqual(gw.shopifyRange(rp), { from: '2026-10-12', to: '2026-10-28' });
const files = await gw.buildFiles('razorpay', rp, m);
const back = new ExcelJS.Workbook(); await back.xlsx.load(files.journal);
const ws = back.worksheets[0];
assert.equal(ws.rowCount, 6); assert.equal(ws.getRow(1).getCell(5).value, 'gross Amount');
assert.equal(ws.getRow(2).getCell(1).numFmt, 'DD.MM.YYYY');
assert.equal(ws.getRow(2).getCell(2).value, 'a@x.com');

// --- Cashfree: reference, e-mail + amount, ambiguous, unknown, refund
const cfHead = ['Event Type', 'Sale Type', 'Customer Email', 'Event Amount', 'Merchant Reference Id', 'Settlement Date'];
const cf = await gw.parseFile('cashfree', await book([
  ['Cashfree settlement'], cfHead,
  ['PAYMENT', 'CREDIT', 'a@x.com', '1,000.00', 'pay_A', '2026-10-28'],
  ['PAYMENT', 'CREDIT', 'b@x.com', 2500.5, 'unknown-ref', '2026-10-28'],
  ['PAYMENT', 'CREDIT', 'dup@x.com', 700, 'r1', '2026-10-28'],
  ['PAYMENT', 'CREDIT', 'solo@x.com', 310, 'r2', '2026-10-28'],
  ['PAYMENT', 'CREDIT', 'nobody@x.com', 50, 'r3', '2026-10-28'],
  ['SETTLEMENT', 'DEBIT', '', 9999, '', '2026-10-28'],
  ['REFUND', 'DEBIT', 'b@x.com', 100, 'rf', '2026-10-28'],
]), 'cf.xlsx');
assert.equal(cf.rows.length, 6, 'only PAYMENT and REFUND rows');
assert.equal(cf.rows[0].amount, 1000);
const c = gw.match(cf, idx);
assert.deepEqual(c.map((r) => [r.status, r.by || '']), [['matched', 'payment id'], ['matched', 'e-mail + amount'], ['review', ''], ['review', 'e-mail only'], ['unmatched', ''], ['review', '']].map(([s, b], i) => (i === 3 ? ['review', 'e-mail only'] : [s, b])));
assert.match(c[2].problem, /2 orders of this customer/); assert.match(c[3].problem, /differs from the order/);
assert.equal(c[5].kind, 'refund'); assert.match(c[5].problem, /none for ₹100/);
assert.equal(gw.taxRows('cashfree', cf).length, 0, 'a report without charge columns has no commission');

const cfc = await gw.parseFile('cashfree', await book([
  ['Settlement Reconciliation Details'],
  ['Event Type', 'Sale Type', 'Customer Email', 'Event Amount', 'Merchant Reference Id', 'Settlement Date', 'Transaction Service Charge', 'Txn ST/GST'],
  ['PAYMENT', 'CREDIT', 'a@x.com', 1000, 'pay_A', '2026-10-01 19:54:38', 17.5, 3.15],
  ['PAYMENT', 'CREDIT', 'b@x.com', 2500, 'pay_B', '2026-10-01 19:54:38', 40, 7.2],
  ['REFUND', 'DEBIT', 'a@x.com', 400, 'pay_A', '2026-10-01 19:54:38', 7, 1.26],      // a refund carries the original charge: not counted
  ['PAYMENT', 'CREDIT', 'c@x.com', 300, 'pay_C', '2026-10-03 10:00:00', 5, 0.9],
  ['OD_SETTLEMENT_CHARGE', 'DEBIT', '', 700, '', '2026-10-03 10:00:00', 0, 0],
]), 'cf.xlsx');
assert.deepEqual(cfc.commissions, [{ date: '2026-10-01', amount: 67.85 }, { date: '2026-10-03', amount: 5.9 }]);
assert.equal(cfc.commission, 73.75);
assert.deepEqual(gw.taxRows('cashfree', cfc).map((r) => [r[0], r[1], r[2], r[4]]), [['2026-10-01', 'Cashfree Receivable', 'Cashfree Commission Paid', 67.85], ['2026-10-03', 'Cashfree Receivable', 'Cashfree Commission Paid', 5.9]]);

// --- reconcile: the old refund is found by payment id, junk references are not looked up
const OLD = 'rOLDrefundOLDrefundOLDre1';   // r + 24 characters
const oldOrder = order('#900', 'old@x.com', 1500, OLD);
const named = order('#900901', 'named@x.com', 700, 'pay_N');
const looked = [];
const fakeShopify = {
  fetchByPaymentIds: async (ids) => { looked.push(...ids); return [...orders, oldOrder].filter((o) => o.transactions.some((t) => ids.includes(t.paymentId))); },
  fetchByOrderNumbers: async (nums) => (nums.includes('900901') ? [named] : []),
  indexOrders,
};
const rec = await gw.reconcile('razorpay', { gateway: 'razorpay', rows: [
  { kind: 'payment', date: '2026-10-28', ref: 'pay_A', amount: 1000, entity: 'payment' },
  { kind: 'refund', date: '2026-10-28', ref: OLD, amount: 500, entity: 'refund' },
  { kind: 'payment', date: '2026-10-28', ref: 'Ronin (Demo) i', amount: 9, entity: 'payment' },
  { kind: 'payment', date: '2026-10-28', ref: 'previous order id - #900901', amount: 700, entity: 'payment' },
  { kind: 'payment', date: '2026-10-28', ref: '#900901', amount: 50, entity: 'payment' },
], commission: 0, commissionDate: null, entities: {} }, fakeShopify);
assert.deepEqual(looked.sort(), ['pay_A', OLD].sort(), 'only the references of the report are searched — not a date range; junk and order-number references are not payment ids');
assert.equal(rec.orders, 3, 'pay_A, the old refund order and #900901 — nothing else is read');
assert.equal(gw.orderNoIn('previous order id - #984286'), '984286'); assert.equal(gw.orderNoIn('Ronin (Demo) i'), null); assert.equal(gw.orderNoIn('123456'), '123456');
assert.deepEqual(rec.rows.map((r) => [r.status, r.orderNumber]), [['matched', '1001'], ['matched', '900'], ['unmatched', ''], ['matched', '900901'], ['review', '900901']]);
assert.equal(rec.rows[3].by, 'order number in reference'); assert.equal(rec.rows[3].email, 'named@x.com');
assert.match(rec.rows[4].problem, /order total is ₹700/);
// the difference and its % of Shopify's amount: ₹50 against an order of ₹700 is 92.86% less
assert.deepEqual([rec.rows[4].shopifyAmount, rec.rows[4].diff, rec.rows[4].diffPct], [700, -650, -92.86]); assert.match(rec.rows[4].problem, /−₹650, −92\.86% of Shopify's/);
assert.deepEqual(gw.difference(1030, 1000), { shopifyAmount: 1000, diff: 30, diffPct: 3, diffOver: true }); assert.equal(gw.difference(5, 0).diffPct, null);
assert.equal(gw.difference(1010, 1000).diffOver, false, 'exactly 1% is still within the limit'); assert.equal(gw.difference(1010.1, 1000).diffOver, true); assert.equal(gw.difference(970, 1000).diffOver, true, 'under by 3%'); assert.equal(rec.rows[4].diffOver, true);
assert.equal(rec.rows[0].diff, undefined, 'a row that agrees has no difference');

// --- is it already in Tally? (a fake journal reader)
const tjr = (no, date, narration, lines, extra = {}) => ({ no, date, narration, lines: lines.map(([ledger, amount]) => ({ ledger, amount, bills: [] })), cancelled: false, optional: false, ...extra });
const seen = [];
const askedFor = new Set();
const fakeTally = { journalsInRange: async (f, t, o) => { seen.push([f, t]); askedFor.add(o?.ledger); return [
  tjr('101', '20261028', 'pay_A', [['a@x.com', 1000], ['Razorpay Payment Receivable', -1000]]),            // the payment, booked
  tjr('102', '20261028', 'pay_B', [['b@x.com', 500], ['razorpay payment receivable', -500]]),             // booked twice
  tjr('103', '20261029', 'pay_B', [['b@x.com', 500], ['Razorpay Payment Receivable', -500]]),
  tjr('104', '20261028', 'pay_C', [['c@x.com', 70], ['Razorpay Payment Receivable', -70]], { cancelled: true }),   // cancelled: not booked
  tjr('105', '20261028', 'pay_D', [['Razorpay Payment Receivable', 40], ['d@x.com', -40]]),             // a refund, not the payment
  tjr('106', '20261028', '', [['Razorpay Payment Receivable', 12.5], ['Razorpay Commission Paid', -12.5]]),
].filter((j) => j.date >= f && j.date <= t); } };
const tr = (kind, ref, amount) => ({ kind, date: '2026-10-28', ref, amount, status: 'matched' });
const tc = await gw.tallyCheck('razorpay', { commission: 12.5, commissionDate: '2026-10-28' },
  [tr('payment', 'pay_A', 1000), tr('payment', 'pay_B', 500), tr('payment', 'pay_C', 70), tr('payment', 'pay_D', 40), tr('refund', 'pay_D', 40), tr('payment', 'pay_A', 999), tr('payment', '', 5)],
  fakeTally, { today: '2026-11-20' });
assert.deepEqual(tc.rows.map((r) => r.tally.state), ['booked', 'booked', 'missing', 'missing', 'booked', 'missing', 'missing']);
assert.equal(tc.rows[0].tally.no, '101'); assert.equal(tc.rows[1].tally.times, 2, 'pay_B is in Tally twice');
assert.equal(tc.info.booked, 3); assert.equal(tc.info.missing, 4); assert.equal(tc.info.twice, 1);
assert.equal(tc.info.commission.state, 'booked'); assert.equal(tc.info.commission.no, '106');
assert.deepEqual(seen[0], ['20261028', '20261101'], 'five-day reads from the settlement date'); assert.equal(seen.length, 2, '28 Oct to 4 Nov in two reads');
assert.deepEqual([...askedFor], ['Razorpay Payment Receivable'], 'only the journals on the gateway ledger are read, not every journal of the year');
const left = await gw.buildFiles('razorpay', { commission: 12.5, commissionDate: '2026-10-28' }, tc.rows, { skipBooked: true, commissionBooked: true });
assert.ok(left.journal.length > 0 && left.tax.length > 0);

// --- posting: a fake Tally that keeps what is imported and reads it back
const store = [tjr('101', '20261028', 'pay_A', [['a@x.com', 1000], ['Razorpay Payment Receivable', -1000]])];   // pay_A is already there
const sent = [];
const ledgers = new Map([['a@x.com', 'a@x.com'], ['b.b@x.com', 'b.b@x.com'], ['c@x.com', 'c@x.com'], ['nobill@x.com', 'nobill@x.com']].map(([k, v]) => [k, v]));
const fakeDeps = {
  journalsInRange: async (f, t, o) => store.filter((j) => j.date >= f && j.date <= t),
  existingLedgers: async (names) => new Set(names),
  allLedgerNamesByLower: async () => new Map(ledgers),
  ledgersBillWise: async (names) => new Map(names.map((n) => [n, n !== 'nobill@x.com'])),
  importVouchers: async (vs) => {
    for (const v of vs) {
      sent.push(v);
      store.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: Boolean(v.isoptional),
        lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((b) => ({ name: b.name, type: b.billtype, amount: Number(b.amount) })) })) });
    }
    return { status: '1' };
  },
  yearMaxJournal: async () => 5000, journalNumbersTaken() {}, forgetJournalMax() {},
};
const prow = (kind, ref, email, order, amount, extra = {}) => ({ kind, date: '2026-10-28', ref, email, orderNumber: order, amount, status: 'matched', ...extra });
const report = { commission: 12.5, commissionDate: '2026-10-28', rows: [
  prow('payment', 'pay_A', 'a@x.com', '1001', 1000),                  // already in Tally
  prow('refund', 'pay_B', 'B.B@x.com', '1002', 200),                  // ledger found loosely (dots), listed before its payment
  prow('payment', 'pay_B', 'b.b@x.com', '1002', 500),
  prow('payment', 'pay_C', 'nobill@x.com', '1003', 300),              // ledger without bill-by-bill
  prow('payment', 'pay_D', 'ghost@x.com', '1004', 90),                // no such ledger
  prow('payment', 'pay_E', '', '', 80, { status: 'unmatched' }),      // not matched: never posted
  prow('payment', 'pay_F', 'c@x.com', '1006', 60, { status: 'review' }),
] };
const pr = await gw.postJournals('razorpay', report, fakeDeps, { company: 'Co', optional: true });
assert.equal(pr.posted, 3); assert.equal(pr.alreadyThere, 1); assert.equal(pr.notPostable, 2); assert.equal(pr.blocked.length, 1);
assert.match(pr.blocked[0].reason, /ghost@x.com/); assert.deepEqual(pr.errors, []);
assert.equal(pr.commission.state, 'booked');
assert.deepEqual(sent.map((v) => v.vouchernumber), ['5001', '5002', '5003', '5004'], 'payments first, refund after, commission last; numbers follow the year maximum');
const pay = sent.find((v) => v.narration === 'pay_B' && v.ledgerentries[0].ledgername === 'b.b@x.com');
assert.equal(pay.ledgerentries[0].ledgername, 'b.b@x.com'); assert.equal(pay.ledgerentries[0].billallocations[0].name, '1002'); assert.equal(pay.ledgerentries[0].billallocations[0].billtype, 'Agst Ref');
assert.equal(pay.ledgerentries[1].ledgername, 'Razorpay Payment Receivable'); assert.equal(pay.ledgerentries[1].amount, '-500.00'); assert.equal(pay.isoptional, true);
const refund = sent.find((v) => v.narration === 'pay_B' && v.ledgerentries[0].ledgername === 'Razorpay Payment Receivable');
assert.equal(refund.ledgerentries[0].ledgername, 'Razorpay Payment Receivable'); assert.equal(refund.ledgerentries[0].amount, '200.00');
assert.equal(refund.ledgerentries[1].amount, '-200.00'); assert.equal(refund.ledgerentries[1].billallocations[0].amount, '-200.00');
const nobill = sent.find((v) => v.narration === 'pay_C'); assert.equal(nobill.ledgerentries[0].billallocations, undefined, 'ledger without bill-by-bill: no Agst Ref');
const com = sent.find((v) => v.narration === ''); assert.equal(com.ledgerentries[0].ledgername, 'Razorpay Payment Receivable'); assert.equal(com.ledgerentries[1].ledgername, 'Razorpay Commission Paid'); assert.equal(com.ledgerentries[1].amount, '-12.50');
// a second run posts nothing: everything is in Tally now (the refund and commission included)
const again = await gw.postJournals('razorpay', report, fakeDeps, { company: 'Co', optional: true });
assert.equal(again.posted, 0); assert.equal(again.alreadyThere, 4); assert.equal(sent.length, 4, 'no second posting');
// Tally that drops a batch: the run stops and says so
const drop = { ...fakeDeps, importVouchers: async () => ({ status: '0', error_list: ['Ledger missing'] }) };
const bad = await gw.postJournals('cashfree', { commission: 0, rows: [prow('payment', 'cf1', 'c@x.com', '1010', 10, { date: '2026-10-27' })] }, drop, { company: 'Co' });
assert.equal(bad.posted, 0); assert.equal(bad.failed, 1); assert.match(bad.errors[0], /refused by Tally twice \(Ledger missing\)/); assert.equal(bad.refused.length, 1);

// only the ticked rows (ids), and the commission only when asked
{
  const st = []; const sent2 = [];
  const deps2 = { ...fakeDeps, journalsInRange: async (f, t) => st.filter((j) => j.date >= f && j.date <= t),
    importVouchers: async (vs) => { for (const v of vs) { sent2.push(v); st.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: false,
      lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((b) => ({ name: b.name, type: b.billtype, amount: Number(b.amount) })) })) }); } return { status: '1' }; } };
  const rep2 = { commission: 12.5, commissionDate: '2026-10-28', rows: [
    prow('payment', 'q1', 'a@x.com', '1', 10, { id: 1 }), prow('payment', 'q2', 'a@x.com', '2', 20, { id: 2 }), prow('payment', 'q3', 'a@x.com', '3', 30, { id: 3 }) ] };
  const one = await gw.postJournals('razorpay', rep2, deps2, { company: 'Co', only: new Set([2]), commission: false });
  assert.equal(one.posted, 1); assert.deepEqual(sent2.map((v) => v.narration), ['q2'], 'only the ticked row, no commission');
  assert.equal(one.commission, null);
  const rest = await gw.postJournals('razorpay', rep2, deps2, { company: 'Co', only: new Set([1, 2]), commission: true });
  assert.equal(rest.posted, 1); assert.equal(rest.alreadyThere, 1); assert.deepEqual(sent2.map((v) => v.narration), ['q2', 'q1', ''], 'q2 is not posted again; q3 was never ticked');
}

// --- commission per day: check, post, and the Cashfree New Ref bill
{
  const st = [tjr('201', '20261001', '', [['Cashfree Receivable', 67.85], ['Cashfree Commission Paid', -67.85]])];   // 1 Oct is booked already
  const sent3 = [];
  const deps3 = { ...fakeDeps, journalsInRange: async (f, t) => st.filter((j) => j.date >= f && j.date <= t),
    importVouchers: async (vs) => { for (const v of vs) { sent3.push(v); st.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: false,
      lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((b) => ({ name: b.name, type: b.billtype, amount: Number(b.amount) })) })) }); } return { status: '1' }; } };
  const rep3 = { commission: 73.75, commissionDate: '2026-10-03', commissions: cfc.commissions, rows: [] };
  const chk = await gw.tallyCheck('cashfree', rep3, [], deps3, { today: '2026-10-30' });
  assert.deepEqual(chk.info.commission.items.map((x) => x.state), ['booked', 'missing']); assert.equal(chk.info.commission.missing, 1); assert.equal(chk.info.commission.missingAmount, 5.9);
  assert.equal(gw.taxRows('cashfree', { commissions: chk.info.commission.items }, { skipBooked: true }).length, 1, 'only the day not booked is in the Tax Journal file');
  const done = await gw.postJournals('cashfree', rep3, deps3, { company: 'Co' });
  assert.equal(done.commissions, 1); assert.deepEqual(done.errors, []);
  assert.equal(sent3.length, 1); const cv = sent3[0];
  assert.equal(cv.date, '20261003'); assert.equal(cv.narration, ''); assert.equal(cv.ledgerentries[0].ledgername, 'Cashfree Receivable'); assert.equal(cv.ledgerentries[0].amount, '5.90');
  assert.equal(cv.ledgerentries[1].ledgername, 'Cashfree Commission Paid'); assert.equal(cv.ledgerentries[1].amount, '-5.90');
  assert.deepEqual(cv.ledgerentries[1].billallocations, [{ name: cv.vouchernumber, billtype: 'New Ref', amount: '-5.90' }], 'Cashfree: a New Ref bill named after the voucher');
  const again = await gw.postJournals('cashfree', rep3, deps3, { company: 'Co' });
  assert.equal(again.commissions, 0); assert.equal(sent3.length, 1, 'nothing posted twice');
  // Razorpay's commission line has no bill
  const rz = { commission: 12.5, commissionDate: '2026-10-05', rows: [] };
  await gw.postJournals('razorpay', rz, deps3, { company: 'Co' });
  assert.equal(sent3[1].ledgerentries[1].billallocations, undefined);
}

// --- bad files
await assert.rejects(gw.parseFile('razorpay', await book([['a', 'b'], [1, 2]]), 'x.xlsx'), /does not look like a Razorpay/);
await assert.rejects(gw.parseFile('cashfree', await book([['Event Type', 'Sale Type'], ['PAYMENT', 'CREDIT']]), 'x.xlsx'), /no column: Customer Email/);
// --- the shortfall goes to Razorpay Suspense (as the accounts book it): Dr Suspense / Cr customer, Agst Ref the order
{
  // match(): a payment found by its payment id, a little under Shopify's amount -> `suspense`; over 1%, over-paid, refunds and e-mail-only matches -> none
  const pay = (id, amt) => ({ kind: 'payment', date: '2026-10-28', ref: id, amount: amt, email: 'a@x.com', entity: 'payment' });
  const sm = gw.match({ gateway: 'razorpay', rows: [pay('pay_A', 995), pay('pay_A', 1005), pay('pay_A', 900)] }, idx);
  assert.deepEqual(sm.map((r) => [r.status, r.suspense]), [['review', 5], ['review', undefined], ['review', undefined]], '0.5% short -> 5 to suspense; over-paid and 10% short -> a person');
  assert.match(sm[0].problem, /the ₹5 short goes to Razorpay Suspense/);
  assert.equal(gw.match({ gateway: 'cashfree', rows: [pay('pay_A', 995)] }, idx)[0].suspense, undefined, 'Cashfree has no suspense ledger');
  // buildJournal: the shape the accounts use
  const j = gw.buildJournal({ number: 7, date: '20261028', ledger: 'a@x.com', billWise: true, bill: '1001', narration: '', amount: 5, kind: 'suspense', receivable: 'Razorpay Payment Receivable', suspense: 'Razorpay Suspense' });
  assert.deepEqual(j.ledgerentries.map((l) => [l.ledgername, l.amount, l.isdeemedpositive]), [['Razorpay Suspense', '-5.00', true], ['a@x.com', '5.00', false]]);
  assert.deepEqual(j.ledgerentries[1].billallocations, [{ name: '1001', billtype: 'Agst Ref', amount: '5.00' }]); assert.equal(j.narration, '');
  // posting: payment + suspense journal together, read back; skipped when the invoice is not in Tally
  const st = [], out = [];
  const deps = { ...fakeDeps, journalsInRange: async (f, t) => st.filter((x) => x.date >= f && x.date <= t),
    invoiceBills: async () => new Map([[keyOfT('a@x.com', '1001'), { type: 'New Ref', date: '20261001' }]]),
    importVouchers: async (vs) => { for (const v of vs) { out.push(v); st.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: Boolean(v.isoptional),
      lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((b) => ({ name: b.name, type: b.billtype, amount: Number(b.amount) })) })) }); } return { status: '1' }; } };
  const rep3 = { commission: 0, rows: [prow('payment', 'pay_S1', 'a@x.com', '1001', 995, { id: 1, status: 'review', suspense: 5 }), prow('payment', 'pay_S2', 'a@x.com', '1002', 495, { id: 2, status: 'review', suspense: 5 })] };
  const none = await gw.postJournals('razorpay', rep3, { ...deps, importVouchers: deps.importVouchers }, { company: 'Co', review: true, suspense: false });
  assert.equal(none.suspense.posted, 0); assert.equal(out.length, 2, 'without the option only the two payments');
  out.length = 0; st.length = 0;
  const res = await gw.postJournals('razorpay', rep3, deps, { company: 'Co', review: true, suspense: true });
  assert.deepEqual(res.errors, []); assert.equal(res.posted, 2); assert.equal(res.suspense.posted, 1, 'pay_S1 settles an invoice that is in Tally');
  assert.deepEqual(res.suspense.skipped.map((x) => [x.ref, x.amount]), [['pay_S2', 5]], 'pay_S2: no invoice for order 1002 yet -> left to a person');
  const sus = out.filter((v) => v.ledgerentries.some((l) => l.ledgername === 'Razorpay Suspense'));
  assert.equal(sus.length, 1); assert.equal(sus[0].ledgerentries[1].billallocations[0].name, '1001'); assert.equal(sus[0].narration, '');
  assert.equal(res.rows[0].suspenseNo, sus[0].vouchernumber, 'the row says which Suspense journal went with it');
  const lastLine = out.map((v) => v.vouchernumber); assert.equal(new Set(lastLine).size, 3, 'three journals, three numbers');
}
// --- Cashfree rows with no payment id: the customer's orders of the report's dates are asked for by e-mail, nothing else
{
  const asked = [];
  const cfOrder = order('#777', 'mail@x.com', 450, 'pay_Z');
  const shop = { fetchByPaymentIds: async () => [], fetchByOrderNumbers: async () => [], indexOrders,
    fetchByEmails: async (emails, from, to) => { asked.push([emails, from, to]); return [cfOrder]; } };
  const r = await gw.reconcile('cashfree', { gateway: 'cashfree', rows: [{ kind: 'payment', date: '2026-10-28', ref: '', amount: 450, email: 'Mail@x.com', entity: 'payment' }], commission: 0, entities: {} }, shop);
  assert.deepEqual(asked, [[['mail@x.com'], '2026-10-13', '2026-10-28']], 'one e-mail, the report dates less the look-back');
  assert.deepEqual([r.rows[0].status, r.rows[0].orderNumber, r.rows[0].by], ['matched', '777', 'e-mail + amount']);
  assert.equal(r.orders, 1);
}
// --- posting speed: invoice days limited to the orders' dates; one read-back for several accepted batches
{
  assert.deepEqual(scanWindowsT(['20261207', '20261208', '20261001']), [['20260928', '20261008'], ['20261204', '20261215']], 'two clusters, each padded 3 before / 7 after');
  assert.deepEqual(scanWindowsT(['20261207', '20261218']), [['20261204', '20261225']], 'windows closer than 10 days are merged');
  assert.deepEqual(scanWindowsT(['bad', '', undefined].filter(Boolean)), []);
  const st = [], asked = []; let reads = 0;
  const mk = (n) => Array.from({ length: n }, (_, i) => prow('payment', 'sp' + i, 'a@x.com', String(2000 + i), 10 + i, { id: i + 1, orderDate: i % 2 ? '2026-10-20' : '2026-10-22' }));
  const deps = { ...fakeDeps, journalsInRange: async (f, t) => { reads++; return st.filter((x) => x.date >= f && x.date <= t); },
    invoiceBills: async (p, o) => { asked.push(o); return new Map(); },
    importVouchers: async (vs) => { for (const v of vs) st.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: false,
      lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((b) => ({ name: b.name, type: b.billtype, amount: Number(b.amount) })) })) });
      return { status: '1', data: { import_result: { created: vs.length, errors: 0, exceptions: 0 } } }; } };
  const rows = mk(130);   // 6 batches of 25 on one day
  const big = await gw.postJournals('razorpay', { commission: 0, rows }, deps, { company: 'Co', commission: false });
  assert.equal(big.posted, 130); assert.deepEqual(big.errors, []);
  assert.deepEqual(asked[0].dates.slice(0, 2), ['20261022', '20261020'], 'the invoice look-up gets the orders\' dates');
  assert.ok(reads <= 1 + 1 + 1, `tally check + one read-back for the day, not one per batch (reads: ${reads})`);
  // Tally stops an import at the first voucher it refuses and creates nothing after it (like the real one). Only that voucher is the
  // problem: the rest of the batch and everything after it is still posted.
  const tallyLike = (taken, alwaysBad = () => false) => {
    const store = []; const calls = [];
    return { store, calls, imp: async (vs) => {
      calls.push(vs.map((v) => v.vouchernumber));
      let created = 0, errors = 0, vch = '';
      for (const v of vs) {
        if (taken.has(v.vouchernumber) || store.some((x) => x.no === v.vouchernumber) || v.ledgerentries.some((l) => alwaysBad(l.ledgername))) { errors = 1; vch = ' ' + v.vouchernumber; break; }
        store.push({ no: v.vouchernumber, date: v.date, narration: v.narration, cancelled: false, optional: false,
          lines: v.ledgerentries.map((l) => ({ ledger: l.ledgername, amount: Number(l.amount), bills: (l.billallocations || []).map((x) => ({ name: x.name, type: x.billtype, amount: Number(x.amount) })) })) });
        created++;
      }
      return errors ? { status: '0', error_list: [{ status: '1', data: { import_result: { created, errors, exceptions: 0, vchnumber: vch } } }] } : { status: '1', data: { import_result: { created, errors: 0, exceptions: 0 } } };
    } };
  };
  // 1) a journal number that was taken since the numbers were read: only that voucher is re-sent, with a fresh number
  const taken = new Set(['5001', '5002', '5003']);
  const t1 = tallyLike(taken); let maxReads = 0;
  const d1 = { ...deps, importVouchers: t1.imp, journalsInRange: async (f, t) => t1.store.filter((x) => x.date >= f && x.date <= t), yearMaxJournal: async () => (++maxReads === 1 ? 5000 : 5200), forgetJournalMax() {} };
  const r1 = await gw.postJournals('razorpay', { commission: 0, rows: mk(60) }, d1, { company: 'Co', commission: false });
  assert.deepEqual(r1.errors, []); assert.equal(r1.posted, 60, 'all 60 posted although the first number was taken'); assert.equal(r1.failed, 0); assert.equal(maxReads, 2, 'the numbers were read again once');
  assert.ok(t1.store.every((x) => !taken.has(x.no)));
  // 2) one voucher that Tally always refuses: reported, and the other 59 are posted
  const t2 = tallyLike(new Set(), (name) => name === 'bad@x.com');
  const d2 = { ...deps, importVouchers: t2.imp, journalsInRange: async (f, t) => t2.store.filter((x) => x.date >= f && x.date <= t), yearMaxJournal: async () => 7000, forgetJournalMax() {}, existingLedgers: async (n) => new Set(n), allLedgerNamesByLower: async () => new Map([['a@x.com', 'a@x.com'], ['bad@x.com', 'bad@x.com']]) };
  const rows2 = mk(60); rows2[30] = prow('payment', 'spBad', 'bad@x.com', '9999', 77, { id: 31, orderDate: '2026-10-20' });
  const r2 = await gw.postJournals('razorpay', { commission: 0, rows: rows2 }, d2, { company: 'Co', commission: false });
  assert.equal(r2.posted, 59); assert.equal(r2.failed, 1); assert.deepEqual(r2.refused.map((x) => x.ref), ['spBad']);
  assert.match(r2.errors[0], /spBad ₹77 was refused by Tally twice .* The others were posted/);
  assert.equal(t2.store.length, 59);
}
console.log('gateway: all checks passed');
