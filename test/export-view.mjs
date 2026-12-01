// The Excel / PDF of a tab holds what the screen shows (status card + search).   node test/export-view.mjs
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { gstView, cnView, miView, moView } from '../lib/exportview.mjs';
import { gstReportToXlsx, reportToXlsx, creditNoteReportToXlsx, missingInvoiceToXlsx } from '../lib/excel.mjs';

const docs = [
  { status: 'open', voucher_number: 'INV-1', party: 'Ravi' }, { status: 'overdue', voucher_number: 'INV-2', party: 'Anu', awb: 'A22' },
  { status: 'overdue', voucher_number: 'INV-3', party: 'Bala' }, { status: 'closed', voucher_number: 'INV-4', party: 'Cee' },
  { status: 'cancelled', voucher_number: 'INV-5', party: 'Dev' }, { status: 'open', voucher_number: 'INV-6', party: 'Ravi', portal: { state: 'not_in_tally' } },
];
const missing = [{ status: 'missing', voucher_number: 'M-1' }, { status: 'closed', voucher_number: 'M-2' }];
const rep = { kind: 'ewb', docs, missing, counts: { all: 6, open: 2, overdue: 2, closed: 1, cancelled: 1, returned: 0, notintally: 1, pending: 4 }, missingCounts: { missing: 1, closed: 1 }, builtAt: new Date().toISOString(), from: '2026-11-23', to: '2026-11-29', company: 'Co' };

// the same rules as the screen
assert.deepEqual(gstView(rep, { sub: 'docs', filter: 'overdue' }).rows.map((r) => r.voucher_number), ['INV-2', 'INV-3']);
assert.deepEqual(gstView(rep, { sub: 'docs', filter: 'closed' }).rows.map((r) => r.voucher_number), ['INV-4']);
assert.deepEqual(gstView(rep, { sub: 'docs', filter: 'open' }).rows.map((r) => r.voucher_number), ['INV-1', 'INV-2', 'INV-3', 'INV-6'], 'Open includes overdue, as on screen');
assert.deepEqual(gstView(rep, { sub: 'docs', filter: 'notintally' }).rows.map((r) => r.voucher_number), ['INV-6']);
assert.equal(gstView(rep, { sub: 'docs', filter: '' }).rows.length, 6);
assert.deepEqual(gstView(rep, { sub: 'docs', filter: 'overdue', q: 'a22' }).rows.map((r) => r.voucher_number), ['INV-2'], 'search narrows the card');
assert.deepEqual(gstView(rep, { sub: 'missing', filter: 'missing' }).rows.map((r) => r.voucher_number), ['M-1']);
assert.equal(gstView(rep, { sub: 'docs', filter: 'overdue' }).note, 'Not dispatched / not cancelled — 2 of 6');

const sheetsOf = async (buf) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb; };
const v = gstView(rep, { sub: 'docs', filter: 'overdue' });
let wb = await sheetsOf(await gstReportToXlsx({ ...rep, docs: v.rows, viewNote: v.note }, { sub: 'docs' }));
assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'e-Way Bills'], 'only the sheet that was on screen');
assert.equal(wb.getWorksheet('e-Way Bills').rowCount, 3, 'header + the 2 overdue');
let sumText = JSON.stringify(wb.getWorksheet('Summary').getSheetValues()); assert.ok(sumText.includes('Not dispatched / not cancelled — 2 of 6'));
wb = await sheetsOf(await gstReportToXlsx(rep));   // no view: both sheets, everything, as before
assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'e-Way Bills', 'Missing e-Way Bill']); assert.equal(wb.getWorksheet('e-Way Bills').rowCount, 7);

// Credit Note / Missing Invoice / Material Out views
const cn = [{ status: 'ready', order_no: '100', customer_name: 'Ravi' }, { status: 'error', order_no: '101' }, { status: 'blocked', order_no: '102', rms_items: [{ item: 'KZ ZS10' }] }, { status: 'done', order_no: '103' }];
assert.deepEqual(cnView(cn, { filter: 'blocked' }).rows.map((r) => r.order_no), ['101', '102'], 'blocked includes error / failed');
assert.deepEqual(cnView(cn, { filter: '', q: 'zs10' }).rows.map((r) => r.order_no), ['102']);
const mi = [{ status: 'missing', id: 'A-1' }, { status: 'tally', id: 'A-2' }, { status: 'uc', id: 'A-3', orderNo: 'SO9' }];
assert.deepEqual(miView(mi, { filter: 'missing' }).rows.map((r) => r.id), ['A-1']); assert.deepEqual(miView(mi, { filter: '', q: 'so9' }).rows.map((r) => r.id), ['A-3']);
const mo = [{ status: 'ready', wcid: 'W1', customer: 'Ravi' }, { status: 'blocked', wcid: 'W2', mi: { stockItem: 'Item X' } }];
assert.deepEqual(moView(mo, { status: 'blocked' }).rows.map((r) => r.wcid), ['W2']); assert.deepEqual(moView(mo, { q: 'item x' }).rows.map((r) => r.wcid), ['W2']);

// the Summary of each other workbook says what was selected
const m = miView(mi, { filter: 'missing' });
wb = await sheetsOf(await missingInvoiceToXlsx({ builtAt: new Date().toISOString(), from: 'a', to: 'b', type: 'Sales', series: '*', scanned: 3, counts: { missing: 1, tally: 1, uc: 1 }, rows: m.rows, groups: [], viewNote: m.note }));
assert.ok(JSON.stringify(wb.getWorksheet('Summary').getSheetValues()).includes('Truly missing — 1 of 3')); assert.equal(wb.getWorksheet('Missing Vouchers').rowCount, 2);
console.log('export-view: ok');
