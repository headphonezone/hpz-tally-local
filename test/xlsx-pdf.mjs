// "Download PDF": a workbook -> printable HTML (landscape tables).   node test/xlsx-pdf.mjs
import assert from 'node:assert/strict';
import { tableToXlsx, xlsxToPdfHtml } from '../lib/excel.mjs';
const buf = Buffer.from(await tableToXlsx({ sheets: [
  { name: 'Orders', columns: ['Invoice', 'Customer', 'Amount'], rows: [['A1', 'Ravi <b>&co', 1499.5], ['A2', 'Anu', 20]] },
  { name: 'Empty', columns: ['X'], rows: [] },
  { name: 'Big', columns: ['N'], rows: Array.from({ length: 50 }, (_, i) => [i]) },
] }));
const h = await xlsxToPdfHtml(buf, { title: 'unicommerce sales', maxRows: 10 });
assert.ok(h.startsWith('<div style="font-family:'), 'starts with the div buildPdf marks as the sheet');
assert.ok(h.includes('unicommerce sales — Orders') && h.includes('unicommerce sales — Big'));
assert.ok(h.includes('Ravi &lt;b&gt;&amp;co') && !h.includes('<b>&co'), 'cells are escaped');
assert.ok(h.includes('<td class="n">1,499.5</td>') || h.includes('<td class="n">1499.5</td>'), 'numbers are right-aligned');
assert.ok(h.includes('2 rows') && h.includes('50 rows — the first 10 are shown here; the Excel has them all'));
assert.equal((h.match(/class="landscape blk"/g) || []).length, 3, 'every sheet (even one with only a header) is a landscape block');
assert.ok(!h.includes('>Nothing to show'));
console.log('xlsx-pdf: ok');
