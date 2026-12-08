// Material In tab: the Customer Return Receipt sheet (a Google Form's responses) is read, and every row whose Return Status is "WCID" and
// that has no Material In in Tally yet becomes one: voucher number = reference = the WCID (Return Ref No), party = the customer's email
// ledger, narration = the order number, the item (Model Name) into Service Godown, dated the day the receipt was entered.
// Rows with another status are not touched; the ones that carry a WCID-style code anyway are listed for a look ("check status").
import { resolveItem } from './replacements.mjs';
import { materialInVoucher } from './tally.mjs';
import { buildCustomerLedger } from './ucsales.mjs';

const SHEET_ID = process.env.RECEIPT_SHEET_ID || '1SDZveDOrMJ8cz-TjIQQ62em58mmH5dhQdn92b-FNHm4';
const SHEET_GID = process.env.RECEIPT_SHEET_GID || '1639649270';
const BATCH_SIZE = 50;
const WCID_LIKE = /^[A-Z]{2,5}\d{3,6}$/;
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

// --- CSV (RFC 4180: quotes, doubled quotes, line breaks inside a field) ---------------------------------
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = ''; rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// "22/05/2026 17:56:26" or "08/12/2026, 13:14:36" (the sheet's day/month order) -> 20260522; null when it is not a real date.
export function stampDate(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  const [d, mo, y] = [+m[1], +m[2], +m[3]];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return `${y}${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}`;
}

const NEED = ['timestamp', 'customer name', 'customer email id', 'model name', 'quantity no', 'order no', 'return status', 'return ref no'];

// The rows of the sheet entered between `from` and `to` (YYYYMMDD), as plain objects.
export function readReceipts(csvText, { from, to }) {
  const table = parseCsv(csvText);
  const head = (table.shift() || []).map((h) => h.trim().toLowerCase());
  const at = Object.fromEntries(NEED.map((n) => [n, head.indexOf(n)]));
  const lost = NEED.filter((n) => at[n] < 0);
  if (lost.length) throw new Error(`the Customer Return Receipt sheet has no column: ${lost.join(', ')} — was it changed?`);
  const out = [];
  for (const r of table) {
    const date = stampDate(r[at.timestamp]);
    if (!date || date < from || date > to) continue;
    out.push({
      date, stamp: String(r[at.timestamp]).trim(), status: String(r[at['return status']] || '').trim(),
      wcid: String(r[at['return ref no']] || '').trim(), name: String(r[at['customer name']] || '').trim(),
      email: String(r[at['customer email id']] || '').trim(), item: String(r[at['model name']] || '').trim(),
      qtyText: String(r[at['quantity no']] || '').trim(), orderNo: String(r[at['order no']] || '').trim(),
    });
  }
  return out;
}

export async function fetchReceiptsCsv(attempts = 3) {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${SHEET_GID}`;
  let last;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(150000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (/^\s*<(!doctype|html)/i.test(text)) throw new Error('Google asked for a sign-in — the sheet must be shared as "anyone with the link can view"');
      return text;
    } catch (err) { last = err; if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i)); }
  }
  throw new Error(`could not read the Customer Return Receipt sheet: ${last.message}`);
}

const qtyOf = (t) => { const m = String(t).match(/(\d+(?:\.\d+)?)/); return m ? Math.max(1, Math.round(+m[1])) : 1; };
const lower = (s) => String(s).trim().toLowerCase();

// tally: { activeCompany, companyPeriod, voucherNumbersOfType, allLedgerNamesByLower, stockItemUnits }; feed: () => the sheet's CSV text.
export async function buildReceiptReport({ from, to }, tally, { feed = fetchReceiptsCsv, alias = () => null } = {}) {
  if (!from || !to) throw new Error('a from and to date are required');
  const startedAt = Date.now();
  const csvPromise = feed();
  csvPromise.catch(() => {});   // an unawaited rejection would end the process: it is thrown below
  const company = await tally.activeCompany();
  const period = await tally.companyPeriod();
  const have = new Set([...(await tally.voucherNumbersOfType('Material In'))].map((x) => lower(x.voucherNumber || x)));
  const ledgers = await tally.allLedgerNamesByLower();
  const units = await tally.stockItemUnits();
  const sheet = readReceipts(await csvPromise, { from, to });

  const firstOf = new Map();   // the same WCID entered twice in the window: only the first can be the Material In
  const rows = [];
  const review = [];
  for (const r of sheet) {
    const isWcid = lower(r.status) === 'wcid' && r.wcid;
    if (!isWcid) {
      const code = r.wcid.toUpperCase();
      if (WCID_LIKE.test(code) && !/^RET\d/.test(code) && !have.has(lower(code))) {   // RET60411 is a return number, not a WCID
        review.push({ ...baseRow(r), status: 'review', reason: `Return Status is "${r.status || '(empty)'}" but ${r.wcid} looks like a WCID, and it has no Material In — change the status to WCID in the sheet if it is one` });
      }
      continue;
    }
    const row = baseRow(r);
    const key = lower(r.wcid);
    const retNo = /^RET\d/i.test(r.wcid);
    const party = ledgers.get(lower(r.email));
    const itemName = resolveItem(r.item, false, units, alias);
    const unit = itemName && units.get(itemName);
    if (have.has(key)) { row.status = 'done'; }
    else if (retNo) { row.status = 'blocked'; row.reason = `${r.wcid} is a return number (RET…), not a WCID — correct the status or the reference in the sheet`; }
    else if (firstOf.has(key)) { row.status = 'blocked'; row.reason = `${r.wcid} is in the sheet twice in this period (first on ${firstOf.get(key)}) — one Material In per WCID`; }
    else if (period && ((period.from && r.date < period.from) || (period.to && r.date > period.to))) { row.status = 'blocked'; row.reason = `dated ${r.stamp.slice(0, 10)}, outside this company's period in Tally (${period.from}–${period.to})`; }
    else if (!party && !EMAIL.test(r.email)) { row.status = 'blocked'; row.reason = r.email && r.email !== '-' ? `"${r.email}" is not an email address, so no customer ledger can be made` : 'no customer email in the sheet row, so no customer ledger can be made'; }
    else if (!r.item) { row.status = 'blocked'; row.reason = 'no Model Name in the sheet row'; }
    else if (!itemName) { row.status = 'blocked'; row.reason = `"${r.item}" is not a Tally stock item`; }
    else if (!unit || /not applicable/i.test(unit)) { row.status = 'blocked'; row.reason = `stock item "${itemName}" has no unit in Tally`; }
    else {
      row.party = party || r.email;   // no ledger yet: it is created (named by the email, like every customer ledger) when the row is posted
      if (!party) { row.newLedger = true; row.reason = 'new customer ledger will be created'; }
      row.stockItem = itemName; row.qty = ` ${qtyOf(r.qtyText).toFixed(1)} ${unit}`;
      row.narration = r.orderNo; row.godown = 'Service Godown'; row.batchName = 'Primary Batch';
    }
    if (!firstOf.has(key)) firstOf.set(key, r.stamp.slice(0, 10));
    rows.push(row);
  }
  const all = [...rows, ...review];
  const counts = { ready: 0, done: 0, blocked: 0, review: 0 };
  for (const r of all) counts[r.status]++;
  return { builtAt: new Date().toISOString(), tookMs: Date.now() - startedAt, company, range: { from, to }, counts,
    totals: { sheetRows: sheet.length, materialIn: have.size }, rows: all };
}

function baseRow(r) {
  return { wcid: r.wcid, date: r.date, stamp: r.stamp, sheetStatus: r.status, customer: r.name, email: r.email, sheetItem: r.item, orderNo: r.orderNo,
    status: 'ready', reason: '', party: '', stockItem: '', qty: '', narration: '', godown: '', batchName: '' };
}

// Posts the chosen ready rows. A clean import reply proves nothing (Tally has said "created 1, errors 0" for a voucher that did not land
// right), so the numbers are read back from Tally and that decides.
export async function createMaterialIns(rows, { report, tally, onProgress = () => {} }) {
  const now = await tally.activeCompany();
  if (report.company && now !== report.company) {
    throw new Error(`Tally's open company changed since this list was built ("${report.company}" -> "${now}"). Fetch again before posting.`);
  }
  let eligible = rows.filter((r) => r.status === 'ready' && r.party && r.stockItem);
  const attempted = [];
  const results0 = [];   // rows stopped before their voucher was sent

  // New customers first: one ledger per email (the sheet's rows may name the same customer twice), read back before any voucher uses it.
  const fresh = new Map();
  for (const r of eligible) if (r.newLedger && !fresh.has(lower(r.party))) fresh.set(lower(r.party), r);
  if (fresh.size) {
    const list = [...fresh.values()];
    for (let i = 0; i < list.length; i += 50) {
      try { await tally.importMasters(list.slice(i, i + 50).map((r) => buildCustomerLedger({ email: r.party, name: r.customer, dateYmd: r.date }))); } catch { /* read back below decides */ }
    }
    const made = new Set([...(await tally.existingLedgers(list.map((r) => r.party)))].map(lower));
    eligible = eligible.filter((r) => {
      if (!r.newLedger || made.has(lower(r.party))) return true;
      results0.push({ wcid: r.wcid, created: false, error: `customer ledger "${r.party}" could not be created in Tally` });
      return false;
    });
  }
  for (let i = 0; i < eligible.length; i += BATCH_SIZE) {
    const batch = eligible.slice(i, i + BATCH_SIZE);
    let response;
    try { response = await tally.importVouchers(batch.map((r) => materialInVoucher({ wcid: r.wcid, date: r.date, party: r.party, narration: r.narration, stockItem: r.stockItem, qty: r.qty, godown: r.godown, batchName: r.batchName }))); }
    catch (err) { response = { status: '0', error_list: [err.message] }; }
    attempted.push(...batch.map((row) => ({ row, response })));
    onProgress({ done: Math.min(i + BATCH_SIZE, eligible.length), total: eligible.length });
  }
  const after = new Set([...(await tally.voucherNumbersOfType('Material In'))].map((x) => lower(x.voucherNumber || x)));
  const results = attempted.map(({ row, response }) => {
    const created = after.has(lower(row.wcid));
    return { wcid: row.wcid, created, error: created ? '' : describeFailure(response) };
  });
  results.push(...results0);
  return { company: now, requested: rows.length, eligible: eligible.length + results0.length, created: results.filter((r) => r.created).length,
    failed: results.filter((r) => !r.created).length, ledgersCreated: [...fresh.values()].filter((r) => !results0.some((x) => x.wcid === r.wcid)).length, results };
}

function describeFailure(response) {
  if (!response) return 'no response from Tally';
  if (Array.isArray(response.error_list) && response.error_list.length) return response.error_list.join('; ');
  const errors = (response.data || {}).import_result?.errors;
  return errors ? `Tally refused it (${errors} error${errors > 1 ? 's' : ''})` : 'not found in Tally after import';
}
