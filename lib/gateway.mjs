// Payment Gateway tab: a gateway settlement report (Razorpay / Cashfree, uploaded as Excel) compared with the
// Shopify orders (read through the API, lib/shopify.mjs), and the Journal rows that come out of it.
//
// Ported from the old Streamlit tool (repo Razorpay-Cashfree-Shopify_Automation, Razorpay.py / CashFree.py). The
// journal format is unchanged:
//   a payment:  Cr customer e-mail,  Dr "<Gateway> Payment Receivable"   (Debit Reference No = the Shopify order number)
//   a refund:   Cr "<Gateway> Payment Receivable", Dr customer e-mail
//   Both gateways get one commission journal per settlement date (Razorpay: fee + tax of every row; Cashfree: service charge + GST of the payments): Cr Receivable, Dr "Razorpay Commission Paid",
//   amount = fee (exclusive tax) + tax, summed over every row of the report.
// Dated the gateway's settlement date.
//
// What changed from the old tool: Shopify comes from the API, not an export; Cashfree rows are matched on the
// gateway reference first and on e-mail + amount after, instead of e-mail alone (a customer with two orders got
// the first one's number); and every row is also compared in amount with the Shopify payment it was matched to.

import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { keyOf, paymentBillType } from './billref.mjs';

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

export const GATEWAYS = {
  razorpay: { label: 'Razorpay', receivable: 'Razorpay Payment Receivable', commission: 'Razorpay Commission Paid', suspense: 'Razorpay Suspense' },
  cashfree: { label: 'Cashfree', receivable: 'Cashfree Receivable', commission: 'Cashfree Commission Paid' },
};

// --- reading the Excel -------------------------------------------------------------------------------
const plain = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('result' in v) return plain(v.result);
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if ('text' in v) return v.text;
    if ('error' in v) return null;
  }
  return v;
};
const lc = (v) => String(v ?? '').trim().toLowerCase();

// A long text cell (Razorpay's payment_notes / order_notes run to thousands of characters per row) is never one of
// the columns used, so it is dropped on the way in: an 8 MB report would otherwise need most of a gigabyte.
const slim = (v) => (typeof v === 'string' && v.length > 300 ? '' : v);

export async function readRows(buf, name = '') {
  const grid = [];
  if (/\.csv$/i.test(name)) {
    const wb = new ExcelJS.Workbook();
    await wb.csv.read(Readable.from([Buffer.from(buf)]));
    const ws = wb.worksheets[0];
    if (!ws) throw Object.assign(new Error('The file has no sheet'), { status: 400 });
    ws.eachRow({ includeEmpty: false }, (row) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (c, i) => { cells[i - 1] = slim(plain(c.value)); });
      grid.push(cells);
    });
    return grid;
  }
  try {
    const rd = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([Buffer.from(buf)]), { sharedStrings: 'cache', worksheets: 'emit', styles: 'ignore', hyperlinks: 'ignore' });
    for await (const ws of rd) {
      for await (const row of ws) grid.push(row.values.slice(1).map((v) => slim(plain(v))));
      return grid;   // the first sheet only
    }
  } catch { grid.length = 0; /* a zip layout the streaming reader cannot follow: read it whole instead */ }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.worksheets[0];
  if (!ws) throw Object.assign(new Error('The file has no sheet'), { status: 400 });
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells = [];
    row.eachCell({ includeEmpty: true }, (c, i) => { cells[i - 1] = slim(plain(c.value)); });
    grid.push(cells);
  });
  return grid;
}

// The header row is the first of the top 100 rows that holds at least two of the anchor names: the gateway's
// reports carry summary lines above it.
export function tableFrom(grid, anchors) {
  const want = anchors.map(lc);
  let at = -1;
  for (let i = 0; i < Math.min(grid.length, 100) && at < 0; i++) {
    const vals = (grid[i] || []).filter((v) => v != null && v !== '').map(lc);
    if (want.filter((a) => vals.some((v) => v.includes(a))).length >= 2) at = i;
  }
  if (at < 0) return null;
  const head = (grid[at] || []).map((h) => String(h ?? '').trim());
  const rows = [];
  for (const r of grid.slice(at + 1)) {
    if (!r || !r.some((v) => v != null && v !== '')) continue;
    const o = {};
    head.forEach((h, i) => { if (h) o[h] = r[i] ?? null; });
    rows.push(o);
  }
  return { head, rows };
}

// The column called exactly `want` (any case), else the first whose name contains it.
const col = (head, want) => head.find((h) => lc(h) === lc(want)) || head.find((h) => lc(h).includes(lc(want))) || null;

export function money(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const iso = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
// A date cell as yyyy-mm-dd: a real Excel date, or text as ISO, dd/mm/yyyy, dd-mm-yyyy, dd.mm.yyyy or "28 Oct 2026".
export function dateOf(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return iso(m[1], m[2], m[3]);
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/))) return iso(m[3], m[2], m[1]);
  if ((m = s.match(/^(\d{1,2})[ -]([A-Za-z]{3})[a-z]*[ -,]*(\d{4})/)) && MONTHS[m[2].toLowerCase()]) return iso(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  return null;
}

const missingCols = (head, need) => need.filter((n) => !col(head, n));
const fail = (msg) => Object.assign(new Error(msg), { status: 400 });

// --- Razorpay ----------------------------------------------------------------------------------------
const RP_ANCHORS = ['transaction_entity', 'order_receipt', 'settled_at'];
const RP_NEED = ['transaction_entity', 'order_receipt', 'settled_at', 'credit', 'amount', 'fee (exclusive tax)', 'tax'];
const RP_SKIP = new Set(['settlement.ondemand', 'adjustment']);

export function parseRazorpay(grid) {
  const t = tableFrom(grid, RP_ANCHORS);
  if (!t) throw fail('This does not look like a Razorpay settlement report (no row with transaction_entity / order_receipt / settled_at).');
  const lost = missingCols(t.head, RP_NEED);
  if (lost.length) throw fail(`The Razorpay report has no column: ${lost.join(', ')}.`);
  const c = Object.fromEntries(RP_NEED.map((n) => [n, col(t.head, n)]));
  const entities = {};
  const perDay = new Map();   // settlement date -> fee + tax
  let lastDate = null;
  const rows = [];
  for (const r of t.rows) {
    const entity = lc(r[c.transaction_entity]);
    entities[entity || '(blank)'] = (entities[entity || '(blank)'] || 0) + 1;
    const d = dateOf(r[c.settled_at]);
    perDay.set(d || '', (perDay.get(d || '') || 0) + money(r[c['fee (exclusive tax)']]) + money(r[c.tax]));
    if (d && (!lastDate || d > lastDate)) lastDate = d;
    if (RP_SKIP.has(entity)) continue;
    rows.push({
      kind: money(r[c.credit]) > 0 ? 'payment' : 'refund',
      date: d,
      ref: String(r[c.order_receipt] ?? '').trim(),
      amount: round2(Math.abs(money(r[c.amount]))),
      entity,
    });
  }
  const commissions = commissionList(perDay, lastDate);
  return { gateway: 'razorpay', rows, commission: round2(commissions.reduce((s, x) => s + x.amount, 0)), commissionDate: lastDate, commissions, entities };
}

// One commission (+ tax) journal per settlement date, as the accounts book them. A row with no date goes to the last date.
function commissionList(perDay, lastDate) {
  const out = new Map();
  for (const [d, a] of perDay) { const k = d || lastDate; if (k) out.set(k, (out.get(k) || 0) + a); }
  return [...out].map(([date, amount]) => ({ date, amount: round2(amount) })).filter((x) => x.amount > 0.004).sort((a, b) => a.date.localeCompare(b.date));
}
// Parsed reports (and the tests) may carry just { commission, commissionDate }: that is one journal.
const commissionsOf = (parsed) => parsed.commissions || (parsed.commission > 0 && parsed.commissionDate ? [{ date: parsed.commissionDate, amount: parsed.commission }] : []);

// --- Cashfree ----------------------------------------------------------------------------------------
const CF_NEED = ['Event Type', 'Sale Type', 'Customer Email', 'Event Amount', 'Merchant Reference Id', 'Settlement Date'];

export function parseCashfree(grid) {
  const t = tableFrom(grid, CF_NEED);
  if (!t) throw fail('This does not look like a Cashfree settlement report (no row with Event Type / Sale Type / Customer Email …).');
  const lost = missingCols(t.head, CF_NEED);
  if (lost.length) throw fail(`The Cashfree report has no column: ${lost.join(', ')}.`);
  const c = Object.fromEntries(CF_NEED.map((n) => [n, col(t.head, n)]));
  const entities = {};
  const rows = [];
  // Commission + tax per settlement date = the service charge and GST of the PAYMENT rows (refund rows carry the original
  // payment's charge, already counted with it). Checked to the paisa against the 1–8 Oct 2026 journals in Tally.
  const svc = col(t.head, 'Transaction Service Charge'), gst = col(t.head, 'Txn ST/GST');
  const perDay = new Map();
  let lastDate = null;
  for (const r of t.rows) {
    const type = String(r[c['Event Type']] ?? '').trim().toUpperCase();
    entities[type || '(blank)'] = (entities[type || '(blank)'] || 0) + 1;
    if (type !== 'PAYMENT' && type !== 'REFUND') continue;
    const day = dateOf(r[c['Settlement Date']]);
    if (day && (!lastDate || day > lastDate)) lastDate = day;
    if (type === 'PAYMENT' && svc) perDay.set(day || '', (perDay.get(day || '') || 0) + money(r[svc]) + (gst ? money(r[gst]) : 0));
    rows.push({
      kind: String(r[c['Sale Type']] ?? '').trim().toUpperCase() === 'CREDIT' ? 'payment' : 'refund',
      date: dateOf(r[c['Settlement Date']]),
      ref: String(r[c['Merchant Reference Id']] ?? '').trim(),
      email: String(r[c['Customer Email']] ?? '').trim(),
      amount: round2(Math.abs(money(r[c['Event Amount']]))),
      entity: type.toLowerCase(),
    });
  }
  const commissions = commissionList(perDay, lastDate);
  return { gateway: 'cashfree', rows, commission: round2(commissions.reduce((s, x) => s + x.amount, 0)), commissionDate: lastDate, commissions, entities };
}

export async function parseFile(gateway, buf, name) {
  if (!GATEWAYS[gateway]) throw fail(`Unknown gateway "${gateway}"`);
  let grid;
  try { grid = await readRows(buf, name); }
  catch (err) { throw err.status ? err : fail(`Could not read the file: ${err.message}`); }
  return gateway === 'razorpay' ? parseRazorpay(grid) : parseCashfree(grid);
}

// The Shopify date range the report needs: a payment is settled some days after the order was placed.
export const LOOKBACK_DAYS = 15;
const shiftIso = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export function shopifyRange(parsed) {
  const ds = parsed.rows.map((r) => r.date).filter(Boolean).sort();
  if (!ds.length) return null;
  return { from: shiftIso(ds[0], -LOOKBACK_DAYS), to: ds[ds.length - 1] };
}

// What a report row's reference can be looked up by in Shopify: a payment id ("r" + 24 letters/digits for Razorpay; Cashfree's merchant
// reference can be one too) or an order number. Anything with spaces/brackets ("Ronin (Demo) i") is not looked up.
const LOOKUP_REF = /^[A-Za-z0-9_-]{4,64}$/;

// Read ONLY the Shopify orders the report names — not every order of the date range. A row's reference is a payment id (searched
// in batches, any age) or names an order ("#986997", "previous order id - #984286": looked up by number). Rows still not found
// that carry a customer e-mail (Cashfree) get that customer's orders of the report's dates, to match by e-mail + amount.
// `shopify` is lib/shopify.mjs, passed in so the match itself stays testable without the network.
export async function reconcile(gateway, parsed, shopify, { onProgress } = {}) {
  const range = shopifyRange(parsed);
  if (!range) throw new Error('No dates could be read from the report, so the Shopify orders cannot be chosen.');
  const orders = [], seen = new Set();
  const add = (list) => { for (const o of list) if (!seen.has(o.id)) { seen.add(o.id); orders.push(o); } };
  const refs = [...new Set(parsed.rows.map((r) => String(r.ref ?? '').trim()).filter(Boolean))];
  const ids = refs.filter((x) => LOOKUP_REF.test(x) && !/^\d+$/.test(x));
  if (ids.length) add(await shopify.fetchByPaymentIds(ids, { onProgress }));
  let rows = match(parsed, shopify.indexOrders(orders));
  // Order numbers named in the reference of rows still not found.
  const numbers = [...new Set(rows.filter((r) => r.status === 'unmatched').map((r) => orderNoIn(r.ref)).filter(Boolean))];
  if (numbers.length) { add(await shopify.fetchByOrderNumbers(numbers, { onProgress })); rows = match(parsed, shopify.indexOrders(orders)); }
  // Still not found, with an e-mail in the report: that customer's orders of these dates.
  const emails = [...new Set(rows.filter((r) => r.status === 'unmatched' && r.reportEmail).map((r) => r.reportEmail.toLowerCase()))];
  if (emails.length && shopify.fetchByEmails) { add(await shopify.fetchByEmails(emails, range.from, range.to, { onProgress })); rows = match(parsed, shopify.indexOrders(orders)); }
  return { rows, orders: orders.length, range, older: 0 };
}

// The Shopify order number a reference names: "#986997", "previous order id - #984286", or bare digits.
export const orderNoIn = (ref) => { const m = String(ref ?? '').match(/#\s*(\d{5,8})\b/) || String(ref ?? '').trim().match(/^(\d{5,8})$/); return m ? m[1] : null; };

// --- the match ---------------------------------------------------------------------------------------
const close = (a, b) => Math.abs(a - b) < 0.01;

// Razorpay: order_receipt IS the Shopify payment id. Cashfree: the merchant reference when it is a Shopify
// payment id or order number, else the customer e-mail narrowed by amount; a row with several candidates is
// left "review" rather than guessed.
function findOrder(gateway, row, idx) {
  if (gateway === 'razorpay') {
    const hit = idx.byPayment.get(row.ref);
    if (hit) return { order: hit.order, txn: hit.txn, by: 'payment id' };
    const named = idx.byNumber.get(orderNoIn(row.ref));
    if (named) return { order: named, by: 'order number in reference' };
    return { reason: row.ref ? 'no Shopify payment has this payment id' + (orderNoIn(row.ref) ? ` and order ${orderNoIn(row.ref)} was not found` : '') : 'the report row has no order_receipt' };
  }
  const byRef = idx.byPayment.get(row.ref);
  if (byRef) return { order: byRef.order, txn: byRef.txn, by: 'payment id' };
  const byNo = idx.byNumber.get(orderNoIn(row.ref));
  if (byNo) return { order: byNo, by: 'order number in reference' };
  const mine = idx.byEmail.get(row.email.toLowerCase()) || [];
  if (!mine.length) return { reason: row.email ? 'no Shopify order for this e-mail' : 'the report row has no customer e-mail' };
  const kind = row.kind === 'refund' ? 'REFUND' : 'SALE';
  const withAmt = mine.filter((o) => o.transactions.some((t) => (t.kind === kind || (kind === 'SALE' && t.kind === 'CAPTURE')) && close(t.amount, row.amount)));
  if (withAmt.length === 1) return { order: withAmt[0], by: 'e-mail + amount' };
  if (withAmt.length > 1) return { review: `${withAmt.length} orders of this customer have that amount (${withAmt.map((o) => o.orderNumber).join(', ')})` };
  if (mine.length === 1 && row.kind === 'payment') return { order: mine[0], by: 'e-mail only', warn: `amount ${row.amount} differs from the order's ${mine[0].total}` };
  return { review: `${mine.length} order(s) for this e-mail, none for ₹${row.amount}` };
}

// How far the gateway amount is from Shopify's, as a share of Shopify's: +2.5 = the gateway took 2.5% more than the order/payment.
// Within DIFF_LIMIT_PCT of Shopify's amount is the normal case (shown quietly); further out (diffOver) is shown in red.
export const DIFF_LIMIT_PCT = 1;
export function difference(gatewayAmount, shopifyAmount) {
  const g = round2(gatewayAmount), s = round2(shopifyAmount);
  if (!(s > 0)) return { shopifyAmount: s || 0, diff: round2(g - s), diffPct: null, diffOver: true };
  const diffPct = Math.round(((g - s) / s) * 10000) / 100;
  return { shopifyAmount: s, diff: round2(g - s), diffPct, diffOver: Math.abs(diffPct) > DIFF_LIMIT_PCT };
}
const pctText = (d) => `${d.diff > 0 ? '+' : d.diff < 0 ? '−' : ''}₹${Math.abs(d.diff)}${d.diffPct == null ? '' : `, ${d.diff > 0 ? '+' : d.diff < 0 ? '−' : ''}${Math.abs(d.diffPct)}% of Shopify's`}`;

export function match(parsed, idx) {
  const out = parsed.rows.map((r, i) => {
    const f = findOrder(parsed.gateway, r, idx);
    const row = { id: i + 1, kind: r.kind, date: r.date, ref: r.ref, amount: r.amount, entity: r.entity,
      email: '', orderNumber: '', by: '', status: 'unmatched', problem: f.reason || '', reportEmail: r.email || '' };
    if (f.order) {
      row.email = f.order.email; row.customer = f.order.customer || null; row.orderNumber = f.order.orderNumber; row.by = f.by; row.status = 'matched';
      row.orderDate = f.order.createdAt ? new Date(f.order.createdAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '';
      const shopAmt = f.txn ? f.txn.amount : null;
      const mismatch = (shopify) => { Object.assign(row, difference(r.amount, shopify)); return ` (${pctText(row)})`; };
      // The accounts book a payment that is a little LESS than Shopify's (no-cost EMI, a fee taken off) with a second journal:
      // Dr Razorpay Suspense / Cr the customer, Agst Ref the order — read from Tally 2026-12-10 (18 of them, 0.5-0.9% of the order). Only a payment
      // matched by its payment id, and only within the limit; anything else is looked at by a person.
      const suspenseFor = () => { if (GATEWAYS[parsed.gateway]?.suspense && r.kind === 'payment' && f.by === 'payment id' && row.diff < 0 && !row.diffOver) row.suspense = round2(-row.diff); };
      if (f.warn) { row.status = 'review'; row.problem = f.warn + mismatch(f.order.total); }
      // A refund row carries the original payment's id; it may be part of it, but never more.
      else if (shopAmt != null && (r.kind === 'refund' ? r.amount > shopAmt + 0.01 : !close(shopAmt, r.amount))) { row.status = 'review'; row.problem = `gateway ₹${r.amount} but Shopify payment is ₹${shopAmt}${mismatch(shopAmt)}`; suspenseFor(); if (row.suspense) row.problem += ` — the ₹${row.suspense} short goes to ${GATEWAYS[parsed.gateway].suspense}`; }
      // Found by an order number written in the reference, not by a payment id: no payment to compare, so the order's total.
      else if (!f.txn && f.by === 'order number in reference' && (r.kind === 'refund' ? r.amount > f.order.total + 0.01 : !close(f.order.total, r.amount))) {
        row.status = 'review'; row.problem = `found by order number ${f.order.orderNumber}; gateway ₹${r.amount} but the order total is ₹${f.order.total}${mismatch(f.order.total)}`;
      }
      else if (!row.email) { row.status = 'review'; row.problem = 'the Shopify order has no e-mail, so there is no customer ledger'; }
    } else if (f.review) { row.status = 'review'; row.problem = f.review; }
    return row;
  });
  return out;
}

export function summarise(parsed, rows) {
  const n = (f) => rows.filter(f).length;
  const sum = (f) => round2(rows.filter(f).reduce((s, r) => s + r.amount, 0));
  return {
    total: rows.length, payments: n((r) => r.kind === 'payment'), refunds: n((r) => r.kind === 'refund'),
    matched: n((r) => r.status === 'matched'), review: n((r) => r.status === 'review'), unmatched: n((r) => r.status === 'unmatched'),
    paymentsAmount: sum((r) => r.kind === 'payment'), refundsAmount: sum((r) => r.kind === 'refund'),
    commission: parsed.commission, entities: parsed.entities,
  };
}

// --- is it already in Tally? -------------------------------------------------------------------------
// A booked gateway journal has the gateway reference as its narration, the Receivable ledger on one line (payment: Dr,
// refund: Cr) and the amount. The journals from the first settlement date to a week after the last are read (ten days of
// ~12k journals take a few seconds) and each report row is paired with one journal of the same reference, kind and amount.
// More journals than rows = booked more than once (it happens in the books); more rows than journals = the rest are missing.
const cents = (n) => Math.round(Math.abs(n) * 100);
const ymd = (iso) => iso.replace(/-/g, '');
const isoYmd = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

export async function tallyCheck(gateway, parsed, rows, tally, { onProgress, today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) } = {}) {
  const g = GATEWAYS[gateway];
  const wanted = commissionsOf(parsed);
  const dates = rows.map((r) => r.date).concat(wanted.map((x) => x.date)).filter(Boolean).sort();
  if (!dates.length) return { rows, info: { error: 'No settlement dates, so there is nothing to look up in Tally.' } };
  const from = dates[0], last = dates[dates.length - 1];
  let to = shiftIso(last, 7); if (to > today) to = today; if (to < last) to = last;

  // Only the journals on the gateway's receivable ledger matter (payments, refunds and the commission journal all have a line on it).
  const readJournals = (f, t, o) => tally.journalsInRange(f, t, { ...o, ledger: g.receivable });
  const booked = new Map(), commissions = [];
  let journals = 0;
  for (let f = from; f <= to;) {
    const t = shiftIso(f, 4) < to ? shiftIso(f, 4) : to;
    onProgress?.(`Tally: reading journals ${f} to ${t}…`);
    for (const j of await readJournals(ymd(f), ymd(t), { lines: true })) {
      if (j.cancelled) continue;
      journals++;
      const brief = { no: j.no, date: isoYmd(j.date), optional: j.optional };
      for (const l of j.lines || []) {
        if (lc(l.ledger) === lc(g.receivable) && j.narration.trim()) {
          const key = `${j.narration.trim()}|${l.amount > 0 ? 'refund' : 'payment'}|${cents(l.amount)}`;
          (booked.get(key) || booked.set(key, []).get(key)).push(brief);
        } else if (lc(l.ledger) === lc(g.commission) && l.amount < 0) commissions.push({ ...brief, amount: -l.amount });
      }
    }
    f = shiftIso(t, 1);
  }

  const used = new Map();
  const out = rows.map((r) => {
    const key = `${r.ref}|${r.kind}|${cents(r.amount)}`;
    const list = r.ref ? booked.get(key) || [] : [];
    const n = used.get(key) || 0;
    used.set(key, n + 1);
    const hit = list[n];
    if (!hit) return { ...r, tally: { state: 'missing' } };
    return { ...r, tally: { state: 'booked', no: hit.no, date: hit.date, optional: hit.optional, times: list.length > 1 && n === 0 ? list.length : 0 } };
  });
  // More journals than report rows of the same key: the surplus is shown on the first row of the key.
  const rowsOf = new Map();
  for (const r of out) { const k = `${r.ref}|${r.kind}|${cents(r.amount)}`; rowsOf.set(k, (rowsOf.get(k) || 0) + 1); }
  for (const r of out) {
    const k = `${r.ref}|${r.kind}|${cents(r.amount)}`;
    if (r.tally.state === 'booked' && r.tally.times) { if (booked.get(k).length <= rowsOf.get(k)) r.tally.times = 0; }
  }

  // Each commission day is paired with one booked journal of the same amount: dated that day first, else any unused one.
  let commission = null;
  if (wanted.length) {
    const spent = new Set();
    const items = wanted.map((w) => {
      let i = commissions.findIndex((x, k) => !spent.has(k) && x.date === w.date && close(x.amount, w.amount));
      if (i < 0) i = commissions.findIndex((x, k) => !spent.has(k) && close(x.amount, w.amount));
      if (i < 0) return { ...w, state: 'missing' };
      spent.add(i);
      return { ...w, state: 'booked', no: commissions[i].no, bookedOn: commissions[i].date };
    });
    const miss = items.filter((x) => x.state === 'missing');
    commission = { state: miss.length ? 'missing' : 'booked', total: round2(items.reduce((s, x) => s + x.amount, 0)), days: items.length,
      booked: items.length - miss.length, missing: miss.length, missingAmount: round2(miss.reduce((s, x) => s + x.amount, 0)), no: items.find((x) => x.no)?.no, items };
  }
  const n = (s) => out.filter((r) => r.tally.state === s).length;
  return { rows: out, info: { checkedAt: new Date().toISOString(), from, to, journals, booked: n('booked'), missing: n('missing'),
    twice: out.filter((r) => r.tally.times).length, commission, error: '' } };
}

// --- posting to Tally -----------------------------------------------------------------------------------
// One Journal per payment / refund, as the accounts book them (read from Tally 2026-10-30): payment Cr customer e-mail
// ledger (bill Agst Ref = order number) / Dr Receivable; refund the other way round; dated the settlement date;
// narration = the gateway reference. The Razorpay commission is Cr Receivable / Dr Commission Paid, no narration.
// Same voucher shape and Cr + / Dr − convention as the COD journals (lib/cod.mjs).
const fixed = (x) => round2(x).toFixed(2);
export function buildJournal({ number, date, ledger, billWise, bill, billType = 'Agst Ref', narration, amount, kind, receivable, optional, selfBill = false, suspense = '' }) {
  const amt = fixed(amount);
  const head = { metadata: { type: 'Voucher', vchtype: 'Journal', action: 'Create', objview: 'Accounting Voucher View' },
    date, effectivedate: date, vouchertypename: 'Journal', vouchernumber: String(number), persistedview: 'Accounting Voucher View',
    ...(optional ? { isoptional: true } : {}), narration };
  // The shortfall: Dr Suspense / Cr the customer, settling (Agst Ref) what is left of the order's bill. No narration, as the accounts book it.
  if (kind === 'suspense') return { ...head, ledgerentries: [
    { ledgername: suspense, isdeemedpositive: true, ispartyledger: false, amount: '-' + amt },
    { ledgername: ledger, isdeemedpositive: false, ispartyledger: true, amount: amt, billallocations: [{ name: bill, billtype: 'Agst Ref', amount: amt }] }] };
  if (kind === 'commission') return { ...head, ledgerentries: [
    { ledgername: receivable, isdeemedpositive: false, ispartyledger: false, amount: amt },
    { ledgername: ledger, isdeemedpositive: true, ispartyledger: false, amount: '-' + amt,
      ...(selfBill ? { billallocations: [{ name: String(number), billtype: 'New Ref', amount: '-' + amt }] } : {}) }] };
  const refund = kind === 'refund';   // payment: customer Cr (+), receivable Dr (−); refund the other way round
  const cAmt = refund ? '-' + amt : amt;
  const cust = { ledgername: ledger, isdeemedpositive: refund, ispartyledger: true, amount: cAmt,
    ...(billWise === false || !bill ? {} : { billallocations: [{ name: bill, billtype: billType, amount: cAmt }] }) };
  const recv = { ledgername: receivable, isdeemedpositive: !refund, ispartyledger: false, amount: refund ? amt : '-' + amt };
  return { ...head, ledgerentries: refund ? [recv, cust] : [cust, recv] };
}

const replyErrors = (r) => {
  const list = [...(r?.error_list || []), ...(r?.data?.error_list || [])];
  const txt = list.map((e) => (typeof e === 'string' ? e : e?.error || e?.message || e?.line_error || '')).filter(Boolean);
  const res = r?.data?.import_result || r?.import_result || list.find((e) => e?.data?.import_result)?.data?.import_result;
  if (res && (Number(res.errors) || Number(res.exceptions))) txt.push('Tally reported ' + res.errors + ' error(s)' + (Number(res.exceptions) ? ', ' + res.exceptions + ' exception(s)' : ''));
  return txt.join('; ');
};

const BATCH = 25;
const looseKey = (s) => String(s).toLowerCase().replace(/[.\-\s]/g, '');
// Post every matched row that Tally does not have yet (a fresh Tally check first, so nothing is posted twice), and the
// commission journal when it is missing. Batches never mix dates; each is read back from Tally and compared line by line,
// and a batch with anything missing stops the run (nothing after it is sent). deps is lib/tally.mjs + the number helpers
// of lib/cod.mjs, passed in so this stays testable without Tally.
// review: rows marked "review" may be posted too (only when ticked: they are in `only`). A review row that found its order goes to that
// order's customer, bill = the order number, like a matched row. One that found no single order goes to the customer named in the
// gateway report with no bill (On Account) — never guessed, never "N/A": no e-mail, or no such ledger in Tally, and it is blocked.
const postableStatus = (r, review) => r.status === 'matched' || (review && r.status === 'review');
const ledgerEmail = (r) => r.email || (r.status === 'review' ? r.reportEmail || '' : '');
export async function postJournals(gateway, report, deps, { optional = false, company = '', only = null, commission = true, review = false, suspense = false, onProgress, log } = {}) {
  const g = GATEWAYS[gateway];
  const wantSuspense = Boolean(suspense && g.suspense);
  const say = (message, done, total) => onProgress?.({ message, done, total });
  say('Checking Tally for journals already booked…');
  const fresh = await tallyCheck(gateway, { commission: report.commission, commissionDate: report.commissionDate, commissions: report.commissions }, report.rows, deps, { onProgress: (m) => say(m) });
  if (fresh.info.error) throw new Error(fresh.info.error);
  const result = { posted: 0, failed: 0, alreadyThere: 0, notPostable: 0, blocked: [], errors: [], firstNo: null, lastNo: null, commission: null, commissions: 0, rows: fresh.rows, info: fresh.info };
  const todo = [];
  for (const r of fresh.rows) {
    if (r.tally.state === 'booked') { if (!only || only.has(r.id)) result.alreadyThere++; }
    else if (only && !only.has(r.id)) continue;   // not ticked
    else if (!postableStatus(r, review) || !(r.amount > 0) || !r.date || !r.ref) result.notPostable++;
    else todo.push(r);
  }
  const cItems = commission ? (fresh.info.commission?.items || []).filter((x) => x.state === 'missing') : [];
  const wantCommission = cItems.length > 0;
  if (!todo.length && !wantCommission) return result;

  say('Looking up ' + todo.length + ' customer ledgers…');
  const have = await deps.existingLedgers([g.receivable, g.commission, ...(wantSuspense ? [g.suspense] : [])]);
  for (const l of [g.receivable, ...(wantCommission ? [g.commission] : []), ...(wantSuspense && todo.some((r) => r.suspense) ? [g.suspense] : [])]) if (!have.has(l)) throw new Error('Ledger "' + l + '" is not in the open Tally company.');
  const all = await deps.allLedgerNamesByLower();
  const loose = new Map();
  for (const real of all.values()) { const k = looseKey(real); loose.set(k, loose.has(k) ? null : real); }   // null: two ledgers collide
  const ledgerFor = (email) => all.get(email.toLowerCase()) || loose.get(looseKey(email)) || null;
  // A customer who was never invoiced has no ledger (the sales import makes them). Make one from the Shopify order — named by the
  // e-mail, bill-by-bill on, details from the order's billing address — so their payment / refund can be posted. Each is read
  // back from Tally; one that did not come out is blocked as before.
  result.ledgersCreated = 0;
  if (deps.createLedgers) {
    const need = new Map();   // e-mail (lower) -> { row, first date }
    for (const r of todo) {
      if (!r.email || ledgerFor(r.email)) continue;
      const k = r.email.toLowerCase(), d = ymd(r.date);
      const cur = need.get(k);
      if (!cur) need.set(k, { row: r, date: d }); else if (d < cur.date) cur.date = d;
    }
    if (need.size) {
      say('Creating ' + need.size + ' customer ledger(s) that are not in Tally…');
      const specs = [...need.values()].map(({ row, date }) => ({ email: row.email, name: row.customer?.name || '', mobile: row.customer?.mobile || '', state: row.customer?.state || '',
        addressLines: row.customer?.addressLines || [], dateYmd: date }));
      try { for (let i = 0; i < specs.length; i += 50) { const reply = await deps.createLedgers(specs.slice(i, i + 50)); log?.('Gateway ledgers ' + (i + 1) + '-' + Math.min(i + 50, specs.length), specs.slice(i, i + 50), reply); } }
      catch (err) { result.errors.push('Customer ledgers could not be created: ' + err.message); }
      const names = specs.map((x) => x.email);
      const made = new Set();
      for (let i = 0; i < names.length; i += 150) for (const n of await deps.existingLedgers(names.slice(i, i + 150))) made.add(n);
      for (const n of made) { all.set(n.toLowerCase(), n); loose.set(looseKey(n), loose.has(looseKey(n)) ? null : n); }
      result.ledgersCreated = made.size;
    }
  }
  const ready = [];
  for (const r of todo) {
    const em = ledgerEmail(r);
    const ledger = em ? ledgerFor(em) : null;
    if (!ledger) { result.blocked.push({ ref: r.ref, reason: em ? 'customer ledger "' + em + '" is not in Tally' : 'no customer e-mail' }); continue; }
    ready.push({ row: r, ledger });
  }
  const billWise = ready.length ? await deps.ledgersBillWise([...new Set(ready.map((x) => x.ledger))]) : new Map();
  const postable = ready.filter((x) => {
    x.billWise = billWise.get(x.ledger);
    if (x.billWise === undefined) { result.blocked.push({ ref: x.row.ref, reason: 'ledger "' + x.ledger + '" could not be read from Tally' }); return false; }
    return true;
  });

  // Credits first, refunds after, in date order: as the accounts book them.
  const items = postable.map((x) => ({ date: ymd(x.row.date), kind: x.row.kind, ref: x.row.ref, amount: x.row.amount, ledger: x.ledger, billWise: x.billWise,
    bill: x.row.orderNumber, row: x.row })).sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'refund') - (b.kind === 'refund'));
  for (const c of cItems) items.push({ date: ymd(c.date), kind: 'commission', ref: '', amount: c.amount, ledger: g.commission, commission: true, selfBill: gateway === 'cashfree' });
  // Is the invoice already in Tally? A payment settles it (Agst Ref) only when the invoice holds the bill as New Ref; when the
  // invoice settles the bill itself, or is not there yet, or is On Account, the payment is the New Ref (lib/billref.mjs).
  result.billCheck = { checked: false, settles: 0, waitingForInvoice: 0, invoiceSettlesIt: 0, invoiceOnAccount: 0 };
  const payments = items.filter((x) => x.kind === 'payment' && x.bill && x.billWise !== false);
  if (payments.length && deps.invoiceBills) {
    say('Looking for the invoices of ' + payments.length + ' payments in Tally…');
    try {
      // Only the invoice days that matter: each payment's order date (from Shopify; else 15 days before the payment).
      const dates = payments.map((it) => (it.row.orderDate || '').replace(/-/g, '') || ymd(shiftIso(isoYmd(it.date), -15)));
      const inv = await deps.invoiceBills((m) => say(m), { dates });
      for (const it of payments) {
        const st = inv.get(keyOf(it.ledger, it.bill));
        it.billType = paymentBillType(st, it.date);
        it.hasInvoice = Boolean(st);
        const c = result.billCheck;
        if (st?.type === 'New Ref') { if (it.billType === 'Agst Ref') c.settles++; else c.invoiceSettlesIt++; }
        else if (st?.type === 'Agst Ref') c.invoiceSettlesIt++; else if (st?.type === 'On Account') c.invoiceOnAccount++; else c.waitingForInvoice++;
      }
      // No invoice, and a refund dated BEFORE its payment in this run: the earlier entry opens the bill (New Ref), the later settles it.
      const groups = new Map();
      for (const it of items) if ((it.kind === 'payment' || it.kind === 'refund') && it.bill && it.billWise !== false) (groups.get(keyOf(it.ledger, it.bill)) || groups.set(keyOf(it.ledger, it.bill), []).get(keyOf(it.ledger, it.bill))).push(it);
      for (const g2 of groups.values()) {
        const pays = g2.filter((x) => x.kind === 'payment'), refs = g2.filter((x) => x.kind === 'refund');
        if (!pays.length || !refs.length || pays.some((p) => p.hasInvoice)) continue;
        const firstPay = pays.map((p) => p.date).sort()[0];
        for (const r of refs) if (r.date < firstPay) { r.billType = 'New Ref'; for (const p of pays) p.billType = 'Agst Ref'; }
      }
      result.billCheck.checked = true;
    } catch (err) {
      result.billCheck.error = 'Invoices could not be read from Tally (' + err.message + ') — payments posted as before: Agst Ref, which Tally turns into a New Ref when no invoice holds the bill.';
    }
  }
  // The shortfall journals: one per payment that has one, only where the payment SETTLES an invoice already in Tally (Agst Ref) — with no
  // invoice yet the bill is not there to settle, and that one is left for a person.
  result.suspense = { posted: 0, skipped: [] };
  if (wantSuspense) {
    for (const it of items.filter((x) => x.kind === 'payment' && x.row.suspense > 0)) {
      if (it.billWise === false || !it.bill) { result.suspense.skipped.push({ ref: it.ref, amount: it.row.suspense, reason: 'the customer ledger is not bill-wise' }); continue; }
      if (it.billType !== 'Agst Ref' || !it.hasInvoice) { result.suspense.skipped.push({ ref: it.ref, amount: it.row.suspense, reason: 'its invoice is not in Tally yet (or already settles the bill)' }); continue; }
      items.push({ date: it.date, kind: 'suspense', ref: it.ref, amount: it.row.suspense, ledger: it.ledger, billWise: it.billWise, bill: it.bill, row: it.row, billType: 'Agst Ref', hasInvoice: true });
    }
  }
  const rank = (x) => (x.kind === 'payment' ? 0 : x.kind === 'refund' ? 1 : x.kind === 'suspense' ? 3 : 2);
  items.sort((a, b) => a.date.localeCompare(b.date) || rank(a) - rank(b));
  const batches = [];
  for (const it of items) { const last = batches[batches.length - 1]; if (last && last.length < BATCH && last[0].date === it.date) last.push(it); else batches.push([it]); }

  let next = (await deps.yearMaxJournal(company, (m) => say(m))) + 1;
  let done = 0;
  // Checks one imported batch against what Tally holds (`back`: the day's journals on the gateway/suspense ledgers). Returns how many are missing.
  const verifyBatch = ({ numbered }, back) => {
    const missed = [];
    for (const { it, number } of numbered) {
      const found = back.get(String(number));
      if (!found) { missed.push({ it, number }); continue; }
      const checks = [];
      if (it.kind === 'suspense') {
        const sl = found.lines.find((l) => lc(l.ledger) === lc(g.suspense)), cl = found.lines.find((l) => l !== sl);
        if (!sl || Math.abs(sl.amount + round2(it.amount)) > 0.005) checks.push('suspense line is ' + (sl ? sl.amount : 'missing'));
        if (lc(cl?.ledger) !== lc(it.ledger) || Math.abs((cl?.amount || 0) - round2(it.amount)) > 0.005) checks.push('customer line is ' + (cl?.ledger || 'missing') + ' ' + (cl?.amount ?? ''));
        const b = cl?.bills?.[0]; if (b?.name !== it.bill || b?.type !== 'Agst Ref') checks.push('bill is ' + (b?.name || 'missing') + ' ' + (b?.type || ''));
        if (found.optional !== Boolean(optional)) checks.push(found.optional ? 'Optional in Tally' : 'regular in Tally, sent as Optional');
        result.suspense.posted++; it.row.suspenseNo = found.no;
        result.firstNo ??= found.no; result.lastNo = found.no;
        if (checks.length) result.errors.push('Suspense for ' + it.ref + ' (' + found.no + '): ' + checks.join('; '));
        continue;
      }
      const rl = found.lines.find((l) => lc(l.ledger) === lc(g.receivable)), other = found.lines.find((l) => l !== rl);
      const want = it.kind === 'payment' ? -1 : 1;   // receivable line: payment Dr (−), refund and commission Cr (+)
      if (!rl || Math.abs(rl.amount - want * round2(it.amount)) > 0.005) checks.push('receivable line is ' + (rl ? rl.amount : 'missing'));
      if (lc(other?.ledger) !== lc(it.ledger)) checks.push('other ledger is ' + (other?.ledger || 'missing'));
      if (it.selfBill) { const b = other?.bills?.[0]; if (b?.name !== String(number) || b?.type !== 'New Ref') checks.push('commission bill is ' + (b?.name || 'missing') + ' ' + (b?.type || '')); }
      if (it.kind !== 'commission') {
        if (found.narration.trim() !== it.ref) checks.push('narration is "' + found.narration + '"');
        const b = other?.bills?.[0];
        // The bill type was chosen from the invoices already in Tally (it.billType). When that look-up did not run, Tally decides:
        // an Agst Ref with no invoice behind it becomes a New Ref of the same name — normal, the amount is right, not a warning.
        const want = it.billType || 'Agst Ref';
        const okUnchecked = !it.billType && b?.type === 'New Ref' && b?.name === it.bill;
        if (it.billWise !== false && it.bill && (b?.name !== it.bill || b?.type !== want) && !okUnchecked) checks.push('bill is ' + (b?.name || 'missing') + ' ' + (b?.type || '') + (it.billType ? ' (expected ' + want + ')' : ''));
      }
      if (found.optional !== Boolean(optional)) checks.push(found.optional ? 'Optional in Tally' : 'regular in Tally, sent as Optional');
      const booked = { state: 'booked', no: found.no, date: isoYmd(found.date), optional: found.optional, times: 0 };
      if (it.commission) { result.commissions++; result.commission = { state: 'booked', no: found.no, date: booked.date }; }
      else { it.row.tally = booked; result.posted++; }
      result.firstNo ??= found.no; result.lastNo = found.no;
      if (checks.length) result.errors.push((it.ref || 'commission') + ' (' + found.no + '): ' + checks.join('; '));
    }
    return missed;
  };
  // Tally's own answer to an import says how many it created: when that is all of them (and no error) the batch is accepted and
  // read back later — one read of the day's journals for several batches instead of one per batch (a day is ~1,150 journals,
  // so 46 reads of the whole day). Anything short of "all created" is read back at once, as before, and stops the run.
  const accepted = (reply, n) => { const r = reply?.data?.import_result || reply?.import_result; return Boolean(r) && Number(r.created) === n && !Number(r.errors) && !Number(r.exceptions) && !Number(r.ignored) && !Number(r.cancelled); };
  // Tally stops an import at the first voucher it refuses, so one bad voucher left the whole batch unposted (2026-12-10: journal number
  // 10052499 "already exists" — someone else had used it since the numbers were read). Now only that voucher is the problem: it is sent
  // again alone with a fresh number (the numbers are read again once), the ones after it go in a new batch, and if it is refused a second
  // time it is reported and the run goes on with the rest.
  const queue = batches.slice();
  let renumbered = false;
  result.refused = [];
  const refuse = async (missed, reply) => {
    const first = missed[0].it, rest = missed.slice(1).map((m) => m.it);
    const why = replyErrors(reply) || 'Tally did not say why';
    const front = [];
    if (!first.tries) {
      first.tries = 1; front.push([first]);
      if (!renumbered) {   // a taken number is the usual reason: read the numbers again, once
        renumbered = true; deps.forgetJournalMax();
        say('Tally refused a journal — reading the Journal numbers again…');
        next = Math.max(next, (await deps.yearMaxJournal(company, (m) => say(m))) + 1);
      }
    } else {
      result.failed++; result.refused.push({ ref: first.ref || 'commission', amount: first.amount, reason: why });
      result.errors.push((first.ref || 'commission') + ' ₹' + first.amount + ' was refused by Tally twice (' + why + ') — see Tally\'s import log. The others were posted.');
    }
    if (rest.length) front.push(rest);
    queue.unshift(...front);
    if (result.refused.length > 20) { result.errors.unshift('More than 20 journals were refused by Tally. Stopped; nothing after them was sent.'); return true; }
    return false;
  };
  const READ_BACK_EVERY = 8;   // batches (200 journals) at most between two read-backs
  let pending = [];
  const flush = async () => {
    if (!pending.length) return false;
    const date = pending[0].date, group = pending; pending = [];
    const back = new Map();
    for (const j of await deps.journalsInRange(date, date, { lines: true, ledger: g.receivable })) if (!j.cancelled) back.set(j.no, j);
    if (group.some((x) => x.numbered.some(({ it }) => it.kind === 'suspense'))) for (const j of await deps.journalsInRange(date, date, { lines: true, ledger: g.suspense })) if (!j.cancelled) back.set(j.no, j);
    for (const grp of group) {
      const missed = verifyBatch(grp, back);
      if (!missed.length) continue;
      if (grp.accepted) {   // Tally said "all created" and they are not there: something is wrong with the books, stop
        deps.forgetJournalMax();
        result.errors.unshift(missed.length + ' of ' + grp.numbered.length + ' in the batch from ' + grp.numbered[0].number + ' were accepted by Tally but are not in the books. Stopped; nothing after them was sent.');
        return true;
      }
      if (await refuse(missed, grp.reply)) return true;
    }
    return false;
  };
  while (queue.length) {
    const batch = queue.shift(), left = queue.reduce((n, x) => n + x.length, 0);
    const date = batch[0].date;
    if (pending.length && pending[0].date !== date && await flush()) break;   // a new day: read the last one back first
    const numbered = batch.map((it) => ({ it, number: next++ }));
    done = Math.max(0, items.length - left - batch.length);
    say('Posting ' + (done + 1) + '–' + (done + batch.length) + ' of ' + items.length + ' (dated ' + isoYmd(date) + ')…', done, items.length);
    const vouchers = numbered.map(({ it, number }) => buildJournal({ number, date, ledger: it.ledger, billWise: it.billWise, bill: it.bill, narration: it.kind === 'suspense' ? '' : it.ref, amount: it.amount, kind: it.kind, receivable: g.receivable, suspense: g.suspense, optional, selfBill: it.selfBill, billType: it.billType }));
    let reply;
    try { reply = await deps.importVouchers(vouchers); } catch (err) { reply = { error_list: [err.message] }; }
    log?.('Gateway batch ' + numbered[0].number + '-' + numbered[numbered.length - 1].number, vouchers, reply);
    deps.journalNumbersTaken(company, next - 1);
    const ok = accepted(reply, numbered.length);
    pending.push({ date, numbered, reply, accepted: ok });
    if (!ok || pending.length >= READ_BACK_EVERY) { if (await flush()) break; }
  }
  if (pending.length) await flush();
  return result;
}

// --- the Journal rows (the old tool's columns) ---------------------------------------------------------
export function journalRows(gateway, rows) {
  const g = GATEWAYS[gateway];
  const list = rows.map((r) => {
    const email = r.email || 'N/A', order = r.orderNumber || 'N/A';
    const pay = r.kind === 'payment';
    return [r.date, pay ? email : g.receivable, pay ? g.receivable : email, order, r.amount, r.ref];
  });
  // Credits (customer paid) first, refunds after: same order as the old tool.
  return list.map((x, i) => [x, i]).sort((a, b) => (a[0][1] === g.receivable) - (b[0][1] === g.receivable) || a[1] - b[1]).map(([x]) => x);
}
export const taxRows = (gateway, parsed, { skipBooked = false } = {}) => commissionsOf(parsed).filter((c) => !(skipBooked && c.state === 'booked'))
  .map((c) => [c.date, GATEWAYS[gateway].receivable, GATEWAYS[gateway].commission, '', c.amount, '']);
export const lookupRows = (rows) => rows.map((r) => [r.ref, r.orderNumber || 'N/A', r.email || 'N/A', r.amount, r.date]);

// --- Excel out -----------------------------------------------------------------------------------------
const FILL = { hdr: '1F3864', credit: 'E2EFDA', debit: 'FCE4D6' };
export async function excel(rows, headers, sheet, { journal = false, receivable = '' } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheet);
  const thin = { style: 'thin', color: { argb: 'FFAAAAAA' } };
  const border = { left: thin, right: thin, top: thin, bottom: thin };
  const head = ws.addRow(headers);
  head.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${FILL.hdr}` } };
    c.font = { name: 'Arial', bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    c.alignment = { horizontal: 'center', vertical: 'center' }; c.border = border;
  });
  headers.forEach((_, i) => { ws.getColumn(i + 1).width = 25; });
  for (const r of rows) {
    const row = ws.addRow(r.map((v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : v)));
    row.eachCell({ includeEmpty: true }, (c, i) => {
      c.border = border;
      if (journal) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${String(r[1]) === receivable ? FILL.debit : FILL.credit}` } };
      if (i === 1 && c.value instanceof Date) c.numFmt = 'DD.MM.YYYY';
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// skipBooked: leave out the rows the Tally check found already booked (and the commission journal, if booked).
export async function buildFiles(gateway, parsed, rows, { skipBooked = false } = {}) {
  const g = GATEWAYS[gateway];
  const H = ['Order Date', 'Credit Account', 'Debit Account', 'Debit Reference No', 'gross Amount', 'Narration'];
  const todo = skipBooked ? rows.filter((r) => r.tally?.state !== 'booked') : rows;
  return {
    journal: await excel(journalRows(gateway, todo), H, 'Journal', { journal: true, receivable: g.receivable }),
    tax: await excel(taxRows(gateway, parsed, { skipBooked }), [...H.slice(0, 4), 'Amount', 'Narration'], 'Tax Journal'),
    lookup: await excel(lookupRows(rows), [`${g.label} ID`, 'Order No', 'Email', 'Amount', 'Date'], 'Lookup'),
  };
}
