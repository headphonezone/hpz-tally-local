// What a tab's Excel / PDF should hold: the rows that are on the screen (its status card + the search box), not the whole report.
// These are the same rules the screens use to decide what to show (public/index.html: gstVisible, cnVisible, miRender, and the Material
// Out list in server.mjs), so "Download Excel / PDF" after clicking Overdue or Closed gives exactly that list.
// Every function returns { rows, note }: note says what was selected, e.g. 'Overdue — 8 of 120' (shown on the Summary sheet).

const has = (vals, q) => vals.some((v) => String(v || '').toLowerCase().includes(q));
const note = (label, q, n, total) => `${[label, q ? `search "${q}"` : ''].filter(Boolean).join(' · ') || 'All'} — ${n} of ${total}`;

// --- E-Way Bill / E-Invoice tab ---------------------------------------------------------------------------------------
export const GST_FILTER_LABEL = { open: 'Open (incl. overdue)', overdue: 'Not dispatched / not cancelled', closed: 'Closed', cancelled: 'Cancelled', returned: 'Returned',
  notintally: 'On portal, not in Tally', missing: 'Missing', '': 'All' };
export function gstView(report, { sub = 'docs', filter = '', q = '' } = {}) {
  const all = sub === 'missing' ? report.missing : report.docs;
  const needle = String(q || '').trim().toLowerCase();
  const rows = all.filter((r) => (!filter
      || (filter === 'open' ? ['open', 'overdue'].includes(r.status)
        : filter === 'notintally' ? r.portal?.state === 'not_in_tally' && ['open', 'overdue'].includes(r.status)
        : r.status === filter))
    && (!needle || has([r.voucher_number, r.ref, r.doc_no, r.party, r.awb, r.gstin, r.reference], needle)));
  return { rows, note: note((sub === 'missing' ? 'Missing — ' : '') + (GST_FILTER_LABEL[filter] ?? filter), needle, rows.length, all.length) };
}

// --- Credit Note tab ------------------------------------------------------------------------------------------------------
export function cnView(rows, { filter = '', q = '' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const out = rows.filter((r) => (!filter || r.status === filter || (filter === 'blocked' && ['blocked', 'error', 'failed'].includes(r.status)))
    && (!needle || has([r.order_no, r.customer_name, r.customer_email, r.invoice_no, r.voucher_number, r.created?.voucherNumber, ...(r.rms_items || []).map((i) => i.item)], needle)));
  return { rows: out, note: note(filter ? filter[0].toUpperCase() + filter.slice(1) : 'All', needle, out.length, rows.length) };
}

// --- Missing Invoice tab ---------------------------------------------------------------------------------------------------
const MI_LABEL = { missing: 'Truly missing', tally: 'Cancelled in Tally', uc: 'Cancelled in Unicommerce', '': 'All' };
export function miView(rows, { filter = '', q = '' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const out = rows.filter((r) => (!filter || r.status === filter) && (!needle || has([r.id, r.orderNo, r.series, r.ucStatus], needle)));
  return { rows: out, note: note(MI_LABEL[filter] ?? filter, needle, out.length, rows.length) };
}

// --- Material Out tab (the same filter as /api/rows) ---------------------------------------------------------------------
export function moView(rows, { status = '', q = '' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const out = rows.filter((r) => (!status || r.status === status)
    && (!needle || [r.wcid, r.customer, r.sheetEmail, r.mi?.stockItem, r.mi?.party].some((v) => v && String(v).toLowerCase().includes(needle))));
  return { rows: out, note: note(status ? status[0].toUpperCase() + status.slice(1) : 'All', needle, out.length, rows.length) };
}
