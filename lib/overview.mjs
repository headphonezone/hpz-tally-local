// Generate Report tab: the pure parts (dates, month tallies, "last date done"). The reading of Tally, Unicommerce and
// the GST data is in server.mjs (rpBuild); everything here is plain functions so it can be tested without any of them.

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The financial year that contains `today` (ISO), up to today: { from: '2026-04-01', to: today }.
export function fyBounds(today) {
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  return { from: `${m >= 4 ? y : y - 1}-04-01`, to: today };
}

// The last `n` days before today that are not Sundays, oldest first (ISO). Saturday 28 Nov -> 26, 27 Nov; Monday -> the Friday and Saturday before.
export function lastWorkingDays(todayIso, n = 2) {
  const out = [];
  let t = Date.UTC(+todayIso.slice(0, 4), +todayIso.slice(5, 7) - 1, +todayIso.slice(8, 10));
  while (out.length < n) {
    t -= 864e5;
    const d = new Date(t);
    if (d.getUTCDay() !== 0) out.unshift(d.toISOString().slice(0, 10));
  }
  return out;
}
// 'dd-mm-yyyy' (Unicommerce) -> ISO, '' when it is not one.
export const isoOfOrder = (d) => { const m = /^(\d{2})-(\d{2})-(\d{4})/.exec(d || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
// Per-slot cell for the picking/packing tables: a count, blank when zero.
const cell = (n) => (n ? String(n) : '');
// The picking & packing section (the Packing dashboard's Combined report + the hourly scans of every camera), as styled HTML for the
// screen and the PDF. Slot columns that are empty for everyone are left out.
const SLOT_HOURS = { 'Before 9:30': 0, '5:30-6:00': 0.5, 'above 6:00': 0 };   // every other dashboard slot is a full hour
export function packingHtml(P) {
  if (!P?.people) return '';
  const used = P.slots.filter((s) => P.people.some((p) => (p.pk?.[s] || 0) + (p.kk?.[s] || 0) > 0) || P.cameras.some((c) => (c.hours?.[s] || 0) > 0));
  const t = P.totals || {};
  let h = h2('Picking &amp; Packing — ' + esc(P.label));
  h += `<p style="font-size:12px;margin:2px 0 6px">Packed <b>${num(t.packed || 0)}</b> · Picked <b>${num(t.picked || 0)}</b> · ${t.packers ?? 0} packers, ${t.pickers ?? 0} pickers (${t.both ?? 0} did both) · ${t.atTarget ?? 0} at target</p>`;
  // Packing only and Picking only, per person per hour (the dashboard's Combined report also has a combined page; the report leaves it out).
  // Hours are counted from the slots that kind of work was done in, capped at 8; Avg/Hr is green at the target — packing 35, picking 70).
  const only = (key, total, target, title) => {
    const rows = P.people.filter((p) => (p[total] || 0) > 0).sort((a, b) => b[total] - a[total] || (a.name < b.name ? -1 : 1)).map((p) => {
      const hrs = Math.min(8, P.slots.reduce((s, sl) => s + ((p[key]?.[sl] || 0) > 0 ? SLOT_HOURS[sl] ?? 1 : 0), 0));
      const avg = hrs > 0 ? p[total] / hrs : null;
      return [esc(p.name), ...used.map((s) => cell(p[key]?.[s] || 0)), `<b>${num(p[total])}</b>`, hrs >= 8 ? '8+' : String(hrs),
        avg == null ? '—' : `<b style="color:${avg >= target ? GREEN : '#22262e'}">${avg.toFixed(1)}</b>`];
    });
    return rows.length ? table([title, ...used, 'Total', 'Hrs', 'Avg/Hr'], rows) : '';
  };
  h += only('pk', 'packed', 35, 'Packing only') + only('kk', 'picked', 70, 'Picking only');
  const cams = P.cameras.map((c) => [esc(c.camera), esc(c.floor || ''), ...used.map((s) => cell(c.hours?.[s] || 0)), `<b>${num(c.total)}</b>`]);
  h += table(['Camera scans per hour', 'Floor', ...used, 'Total'], cams);
  for (const e of P.errors || []) h += '<p style="color:' + RED + ';font-size:11px;margin:2px 0">' + esc(e) + '</p>';
  return h;
}
// RMS Hourly Activity (the dashboard's numbers for the cameras D1, D3, D4): returns opened by type and inspections per hour, then the
// openings of each camera per hour.
export function rmsHourlyHtml(H) {
  if (!H?.hours) return '';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(H.date || '') ? dmy(H.date) : esc(H.date || '');
  const cams = (H.by_camera || []).map((c) => c.name).join(', ');
  const opened = (r) => (r.returns_opened ?? ((r.good_return || 0) + (r.RET || 0) + (r.WCID || 0) + (r.Suspense || 0)));
  let h = h2('RMS Hourly Activity — ' + day + (cams ? ' · ' + esc(cams) : ''));
  const rows = H.hours.map((r) => [esc(r.label), cell(r.good_return), cell(r.RTO), cell(r.RET), cell(r.WCID), cell(r.Suspense), `<b>${num(opened(r))}</b>`, `<b>${num(r.inspections_done || 0)}</b>`, cell(r.swaps_done), cell(r.godown_created), cell(r.godown_altered)]);
  const t = H.totals || {};
  rows.push(['<b>Total</b>', ...['good_return', 'RTO', 'RET', 'WCID', 'Suspense'].map((k) => `<b>${num(t[k] || 0)}</b>`), `<b>${num(t.returns_opened || 0)}</b>`, `<b>${num(t.inspections_done || 0)}</b>`,
    `<b>${num(t.swaps_done || 0)}</b>`, `<b>${num(t.godown_created || 0)}</b>`, `<b>${num(t.godown_altered || 0)}</b>`]);
  h += table(['Hour', 'Good return', 'RTO', 'RET', 'WCID', 'Suspense', 'Opened', 'Inspections', 'Swaps', 'Godown new', 'Godown altered'], rows);
  if ((H.by_camera || []).length) {
    const per = H.by_camera.map((c) => {
      const byHour = c.hours.map((x) => (x.good_return || 0) + (x.RET || 0) + (x.WCID || 0) + (x.Suspense || 0));
      return [esc(c.name), ...byHour.map(cell), `<b>${num(byHour.reduce((s, n) => s + n, 0))}</b>`];
    });
    h += table(['Opened per camera', ...H.hours.map((r) => esc(r.label)), 'Total'], per);
  }
  return h;
}

// The day the picking & packing report is for: yesterday, and when that is a Sunday the Saturday before.
export const packingDay = (todayIso) => lastWorkingDays(todayIso, 1)[0];

// '26 Nov' or '26–27 Nov' for the days a check looked at.
export function windowText(win) {
  if (!win?.days?.length) return '';
  const f = (iso) => `${+iso.slice(8, 10)} ${MON[+iso.slice(5, 7) - 1]}`;
  const a = win.days[0], b = win.days.at(-1);
  return a === b ? f(a) : a.slice(5, 7) === b.slice(5, 7) ? `${+a.slice(8, 10)}–${f(b)}` : `${f(a)} – ${f(b)}`;
}

export const monthLabel = (ym) => `${MON[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;   // '2026-04' -> 'Apr 2026'

// Every month from the one of `from` to the one of `to`, as 'yyyy-mm'.
export function monthsBetween(from, to) {
  const out = [];
  let y = +from.slice(0, 4), m = +from.slice(5, 7);
  const ey = +to.slice(0, 4), em = +to.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) { out.push(`${y}-${String(m).padStart(2, '0')}`); if (++m > 12) { m = 1; y++; } }
  return out;
}

// Unicommerce's Tally GST export takes at most about three months: cut [from, to] at calendar quarters (Apr-Jun, Jul-Sep, Oct-Dec, Jan-Mar).
export function quarterChunks(from, to) {
  const out = [];
  let cur = from;
  while (cur <= to) {
    const y = +cur.slice(0, 4), m = +cur.slice(5, 7);
    const qEndMonth = Math.ceil(m / 3) * 3;                       // 3, 6, 9, 12
    const qEnd = new Date(Date.UTC(y, qEndMonth, 0)).toISOString().slice(0, 10);   // last day of that month
    const end = qEnd < to ? qEnd : to;
    out.push([cur, end]);
    cur = new Date(Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 1, +end.slice(8, 10) + 1)).toISOString().slice(0, 10);
  }
  return out;
}

// An order's date 'DD-MM-YYYY' -> 'yyyy-mm' (null when it is not a date).
export function monthOfOrder(ddmmyyyy) {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(ddmmyyyy || '').trim());
  return m ? `${m[3]}-${m[2]}` : null;
}

// Unicommerce orders per month, and how many of them Tally does not have. `isTaken(invoice)` says whether the invoice is in Tally
// (cancelled ones count as in Tally: their number is used). `keep(order)` drops the orders of the other office. Months come
// back in order, including months with no orders.
export function missingSalesByMonth(orders, { isTaken, keep = () => true, from, to }) {
  const by = new Map(monthsBetween(from, to).map((m) => [m, { month: m, orders: 0, missing: 0 }]));
  let undated = 0;
  for (const o of orders) {
    if (!keep(o)) continue;
    const m = monthOfOrder(o.date);
    const row = m && by.get(m);
    if (!row) { undated++; continue; }
    row.orders++;
    if (!isTaken(o.invoice)) row.missing++;
  }
  return { months: [...by.values()], undated };
}

// Journals (from journalsInRange with lines) -> the latest voucher date per group. `groups`: { name: [ledger names] }; a journal
// belongs to every group one of whose ledgers it touches. Cancelled ones are ignored; optional ones count but are tallied apart.
// -> { name: { date: 'yyyymmdd', number, optional: bool, count } | null }
export function latestJournalDates(journals, groups) {
  const out = {};
  for (const [name, ledgers] of Object.entries(groups)) {
    const want = new Set(ledgers.map((l) => l.toLowerCase()));
    let best = null, count = 0;
    for (const j of journals) {
      if (j.cancelled || !(j.lines || []).some((l) => want.has(String(l.ledger).toLowerCase()))) continue;
      count++;
      if (!best || j.date > best.date) best = { date: j.date, number: j.no, optional: j.optional };
    }
    out[name] = best && { ...best, count };
  }
  return out;
}

// Rows per day ('yyyy-mm-dd') from `from` to `to`, every day present (the last week's missing e-Way Bills / e-Invoices).
export function countByDay(rows, dateOf, from, to) {
  const days = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  const by = new Map(days.map((d) => [d, 0]));
  for (const r of rows) { const d = String(dateOf(r) || '').slice(0, 10); if (by.has(d)) by.set(d, by.get(d) + 1); }
  return [...by].map(([date, count]) => ({ date, count }));
}

// The month ('yyyy-mm') of a document row's voucher_date ('yyyy-mm-dd'), for the e-Way Bill / e-Invoice "missing by month".
export function countByMonth(rows, dateOf, from, to) {
  const by = new Map(monthsBetween(from, to).map((m) => [m, 0]));
  for (const r of rows) { const d = String(dateOf(r) || '').slice(0, 7); if (by.has(d)) by.set(d, by.get(d) + 1); }
  return [...by].map(([month, count]) => ({ month, count }));
}

// --- The printable report (PDF) ---------------------------------------------------------------------------------------
// One self-contained HTML page (inline styles, A4) that dispatchmail.buildPdf prints with headless Edge/Chrome. It mirrors the
// page on the Generate Report tab. It must start with a <div style="font-family:…> — buildPdf marks that div as the sheet.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const num = (n) => (n == null || n === '' ? '–' : Number(n).toLocaleString('en-IN'));
const dmy = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${+m[3]} ${MON[+m[2] - 1]} ${m[1]}` : iso || ''; };
const ymdText = (d) => (/^\d{8}$/.test(d || '') ? dmy(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`) : d || '');
const TD = 'padding:4px 8px;border-bottom:1px solid #e6e8ee;font-size:12px';
const RED = '#c0392b', GREEN = '#1e8449';
const table = (head, rows) => `<table style="border-collapse:collapse;width:100%;margin:6px 0 10px">`
  + (head ? `<thead><tr>${head.map((h, i) => `<th style="${TD};text-align:${i ? 'right' : 'left'};background:#eef1f7;font-weight:600">${esc(h)}</th>`).join('')}</tr></thead>` : '')
  + `<tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td style="${TD};text-align:${i ? 'right' : 'left'}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const h2 = (t) => `<h2 style="font-size:15px;margin:18px 0 4px;color:#1d2b4f;border-bottom:2px solid #c9d3ea;padding-bottom:3px">${t}</h2>`;
const bad = (n, text) => `<b style="color:${n ? RED : GREEN}">${text ?? num(n)}</b>`;
const failed = (R, key) => (R.errors?.[key] ? `<p style="color:${RED};font-size:11px">Could not be read: ${esc(R.errors[key])}</p>` : '');

// attention(R): what needs attention, and ONLY that. { lines: [{ section (the heading), label, n }], notes: [text] }.
// lines: what is not posted / missing / overdue (count > 0). notes: a check that could not be read or finished — silence there would look like "all fine".
// sections(R): the same lines for EVERY check that was read, the ones with nothing to do too (n = 0, shown as "Nil"), so the report always lists
// every heading. A check that was not read (no data) is not listed: "Nil" there would claim it is clear.
// The items behind a count, for the SCREEN only (a line's `items`; the PDF and Excel print the counts alone). Cells are plain strings.
const CAP = 300;
const fmtD = (d) => (/^\d{8}$/.test(d || '') ? ymdText(d) : /^\d{4}-\d{2}-\d{2}/.test(d || '') ? dmy(d) : String(d ?? ''));
const istTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const money = (v) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
// keyOf + closeAs: the screen puts a Close button on each row (closeAs says which kind of case it closes: 'fv', 'ewb:docs', 'ewb:missing', ...).
const itemsOf = (head, list, row, keyOf, closeAs) => (Array.isArray(list) && list.length
  ? { head, rows: list.slice(0, CAP).map((x) => row(x).map((c) => String(c ?? ''))), more: Math.max(0, list.length - CAP), ...(keyOf ? { closeKeys: list.slice(0, CAP).map(keyOf), closeAs } : {}) } : null);

export const sections = (R) => build(R).all;
export function attention(R) {
  const { all, notes } = build(R);
  return { lines: all.filter((l) => l.n > 0), notes };
}
function build(R) {
  const all = [], notes = [];
  const add = (section, label, n, items) => { if (n != null && n !== '' && !Number.isNaN(Number(n))) all.push({ section, label, n: Number(n), ...(items && Number(n) > 0 ? { items } : {}) }); };
  const docHead = ['Invoice', 'Date', 'Party', 'Document', 'Deadline'];
  const docRow = (x) => [x.voucher, fmtD(x.date), x.party, x.doc, istTime(x.deadline)];
  const missHead = ['Invoice', 'Date', 'Party', 'Value', 'Why'];
  const missRow = (x) => [x.voucher, fmtD(x.date), x.party, money(x.value), x.reason];
  add('E-Way Bill', 'Not dispatched / not cancelled', R.ewb?.overdue, itemsOf(docHead, R.ewb?.overdueList, docRow, (x) => x.key, 'ewb:docs'));
  add('E-Way Bill', 'Not in Tally (on the GST portal)', R.ewb?.notInTally,
    itemsOf(['Invoice', 'Invoice date', 'e-Way Bill', 'Status', 'Deadline', 'Portal checked'], R.ewb?.notInTallyList,
      (x) => [x.voucher, fmtD(x.date), x.doc, x.status, istTime(x.deadline), istTime(x.checkedAt)]));
  const sideHead = ['Invoice', 'Date', 'Party', 'e-Way Bill', 'Note'], sideRow = (x) => [x.voucher, fmtD(x.date), x.party, x.doc, x.note];
  add('E-Way Bill', 'Cancelled on the portal, not cancelled in Tally', R.ewb?.portalCancelledOnly?.length, itemsOf(sideHead, R.ewb?.portalCancelledOnly, sideRow));
  add('E-Way Bill', 'Cancelled in Tally, not cancelled on the portal', R.ewb?.tallyCancelledOnly?.length, itemsOf(sideHead, R.ewb?.tallyCancelledOnly, sideRow));
  add('Missing E-Way Bill', 'Invoices with no e-Way Bill', R.ewb?.missing, itemsOf(missHead, R.ewb?.missingList, missRow, (x) => x.key, 'ewb:missing'));
  add('E-Invoice', 'Not dispatched / not cancelled', R.einv?.overdue, itemsOf(docHead, R.einv?.overdueList, docRow, (x) => x.key, 'einv:docs'));
  add('Missing E-Invoice', 'Invoices with no e-Invoice (IRN)', R.einv?.missing, itemsOf(missHead, R.einv?.missingList, missRow, (x) => x.key, 'einv:missing'));
  const w = R.window ? ` (${windowText(R.window)})` : '';   // the three checks that look at the last two working days say which
  add('Missing Sales', 'Unicommerce orders not in Tally' + w, R.sales?.errors?.length && !R.sales.missing ? null : R.sales?.missing, itemsOf(['Invoice', 'Order', 'Date', 'Customer'], R.sales?.list, (x) => [x.invoice, x.order, x.date, x.customer]));
  add('Missing Invoice Numbers', 'Invoice numbers missing' + w, R.invoices?.counts?.missing, itemsOf(['Invoice number', 'Date'], R.invoices?.list, (x) => [x.id, fmtD(x.date)]));
  add('Stock Journal', 'Not posted in Tally' + w, R.stock?.pending, itemsOf(['Reference', 'Item', 'Qty'], R.stock?.list, (x) => [x.reference, x.item, x.qty]));
  add('Payment Gateway', 'Journals not posted in Tally', R.gatewayPending?.missing, itemsOf(['Reference', 'Type', 'Date', 'Amount'], R.gatewayPending?.list, (x) => [x.ref, x.kind, fmtD(x.date), money(x.amount)]));
  // 10, 20 and 30 days: each count holds the ones above it too (a unit 35 days in the godown is in all three).
  const sg = R.serviceGodown, sgHead = ['Reference', 'RMA', 'Type', 'Product', 'Days'], sgRow = (x) => [x.ref, x.rma_number, x.return_type, x.product_name, x.days];
  const sgT = sg?.threshold_days ?? 10;
  add('Service Godown', `Not moved for more than ${sgT} days`, sg?.over_threshold, itemsOf(sgHead, sg?.units, sgRow));
  add('Service Godown', 'Not moved for more than 20 days', sg?.over20, itemsOf(sgHead, (sg?.units || []).filter((x) => x.days > 20), sgRow));
  add('Service Godown', 'Not moved for more than 30 days', sg?.over30, itemsOf(sgHead, (sg?.units || []).filter((x) => x.days > 30), sgRow));
  // BOEs booked in Ferrari Video with no matching sale to Headphone Zone: (1) no sale made at all, (2) a sale made but its items/quantities differ.
  const fvList = R.fvSales?.list || [], fvKind = (k) => fvList.filter((x) => (x.kind || 'nosale') === k);
  const fvRead = R.fvSales && (R.fvSales.noSale !== undefined || R.fvSales.unsold != null);   // Ferrari Video not open: nothing was read, so no "Nil"
  const fvN = (k) => (!fvRead ? null : R.fvSales.noSale !== undefined ? R.fvSales[k === 'nosale' ? 'noSale' : 'mismatch'] : k === 'nosale' ? R.fvSales.unsold : 0);   // older results had one count
  add('No Sales Transfer Made to HPZ', 'No sale made to Headphone Zone', fvN('nosale'), itemsOf(['Purchase voucher', 'Date', 'BOE'], fvKind('nosale'), (x) => [x.number, fmtD(x.date), x.boe], (x) => x.key, 'fv'));
  add('No Sales Transfer Made to HPZ', 'Sale made, but items / quantities do not match the purchase', fvN('mismatch'),
    itemsOf(['Purchase voucher', 'Date', 'BOE', 'Closest sale', 'What differs'], fvKind('mismatch'),
      (x) => [x.number, fmtD(x.date), x.boe, x.closest, (x.diffs || []).slice(0, 4).join('; ') + ((x.diffs || []).length > 4 ? `; +${x.diffs.length - 4} more` : '')], (x) => x.key, 'fv'));
  const label = { gst: 'e-Way Bill / e-Invoice', invoiceRead: 'the voucher numbers', invoices: 'missing invoice numbers', sales: 'missing sales', stock: 'Stock Journals', fvSales: 'the sales transfer to HPZ', packing: 'Picking & Packing', rmsHourly: 'RMS Hourly Activity', serviceGodown: 'the Service Godown' };
  for (const [k, v] of Object.entries(R.errors || {})) notes.push('Could not read ' + (label[k] || k) + ': ' + v);
  for (const k of ['ewb', 'einv']) for (const w of R[k]?.warnings || []) notes.push(w);
  if (R.sales?.errors?.length) notes.push('Missing sales is incomplete — Unicommerce failed for: ' + R.sales.errors.map((e) => e.range + ' (' + e.message + ')').join('; '));
  if (R.invoices?.note) notes.push(R.invoices.note);
  if (R.fvSales?.note) notes.push(R.fvSales.note);
  if (R.packing?.note) notes.push(R.packing.note);
  if (R.rmsHourly?.note) notes.push(R.rmsHourly.note);
  if (R.serviceGodown?.note) notes.push(R.serviceGodown.note);
  if (R.stock && !R.stock.checked && R.stock.note) notes.push('Stock Journals could not be checked against Tally: ' + R.stock.note);
  return { all, notes };
}

export function reportHtml(R) {
  const A = attention(R), L = sections(R);
  let h = "<div style=\"font-family:-apple-system,'Segoe UI',Roboto,sans-serif;color:#22262e;max-width:860px;margin:0 auto;padding:20px\">";
  // The whole report is landscape: the title and counts, then Picking & Packing and RMS Hourly Activity, each on its own page.
  // (The title is inside the landscape block too — outside it, it would sit alone on a portrait first page.)
  h += '<div class="landscape">';
  h += '<h1 style="font-size:20px;margin:0 0 2px;color:#1d2b4f">Report</h1><p style="margin:0 0 10px;font-size:12px;color:#555">' + esc(R.company) + ' · ' + (R.window ? 'sales, invoice numbers and stock journals: ' + windowText(R.window) : dmy(R.from) + ' to ' + dmy(R.builtAt.slice(0, 10))) + ' · generated ' + esc(new Date(R.builtAt).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' })) + ' IST</p>';
  // Lines of the same section (E-Way Bill: Not dispatched / not cancelled, Not in Tally) share one heading.
  // Every check that was read has its heading; one with nothing to do says "Nil".
  for (let i = 0; i < L.length;) {
    let j = i; while (j < L.length && L[j].section === L[i].section) j++;
    h += h2(esc(L[i].section)) + table(null, L.slice(i, j).map((l) => [esc(l.label), bad(l.n, l.n ? undefined : 'Nil')]));
    i = j;
  }
  if (!A.lines.length && !A.notes.length) h += '<p style="font-size:14px;color:' + GREEN + '"><b>Nothing needs attention.</b></p>';
  for (const n of A.notes) h += '<p style="color:' + RED + ';font-size:12px;margin:4px 0">' + esc(n) + '</p>';
  h += '</div>';
  // The wide tables (picking & packing, RMS hourly) each start on their own page of the PDF.
  const land = (x) => (x ? `<div class="landscape" style="break-before:page">${x}</div>` : '');
  return h + land(packingHtml(R.packing)) + land(rmsHourlyHtml(R.rmsHourly)) + '</div>';
}
