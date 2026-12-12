// Offline checks: a Unicommerce sale whose ORDER is already on a live Sales invoice in Tally (under another number) is blocked,
// and so is an order that has two invoices in the same list. Cases from Tally, 2026-12-12.
//   node test/uc-order-check.mjs
import assert from 'node:assert/strict';
import { orderKey, invoicesByOrder, orderAlreadyInvoiced, orderTwiceInList } from '../lib/ucsales.mjs';

assert.equal(orderKey('#1128114'), '1128114');
assert.equal(orderKey(' 1128114 '), '1128114');
assert.equal(orderKey('#hzm-77'), 'HZM-77');
assert.equal(orderKey(''), '');

// Invoice-number maps as ucTakenNumbers / ucTakenLater build them: number -> { cancelled, date, ref }.
const period = new Map([
  ['HPZPL2627-142820', { cancelled: false, date: '20260828', ref: '1128114' }],   // entered in August under another number
  ['HPZPL2627-150001', { cancelled: true, date: '20260903', ref: '1149999' }],    // cancelled: does not count
  ['HPZPL2627-150002', { cancelled: false, date: '20260903', ref: '' }],          // no order number: ignored
]);
const later = new Map([['HPZPL2627-142820', { cancelled: false, date: '20260828', ref: '1128114' }], ['HPZPL2627-205900', { cancelled: false, date: '20261110', ref: '1214956' }]]);
const byOrder = invoicesByOrder(period, later);
assert.deepEqual(byOrder.get('1128114'), [{ no: 'HPZPL2627-142820', date: '20260828' }]);   // listed once although in both maps
assert.equal(byOrder.has('1149999'), false);
assert.equal(byOrder.size, 2);

// #1128114: Unicommerce's own invoice HPZPL2627-140041 must not be posted again.
const p = orderAlreadyInvoiced('HPZPL2627-140041', '#1128114', byOrder);
assert.match(p, /order #1128114 is already in Tally as HPZPL2627-142820 \(28-08-2026\)/);
assert.match(p, /post it by hand/);
// The invoice that IS the one in Tally is not a clash with itself (that case is "already in Tally" by number).
assert.equal(orderAlreadyInvoiced('HPZPL2627-142820', '1128114', byOrder), null);
// An order whose only invoice is cancelled, a new order, and a sale with no order number: no problem.
assert.equal(orderAlreadyInvoiced('HPZPL2627-160000', '1149999', byOrder), null);
assert.equal(orderAlreadyInvoiced('HPZPL2627-160001', '1300000', byOrder), null);
assert.equal(orderAlreadyInvoiced('HPZPL2627-160002', '', byOrder), null);

// Two invoices of one order in the same list: both are held back.
const same = new Map([['1237968', ['HPZPL2627-230661', 'HPZPL2627-231443']], ['1300001', ['HPZPL2627-240000']]]);
assert.match(orderTwiceInList('HPZPL2627-231443', '#1237968', same), /order #1237968 has 2 invoices in this list \(HPZPL2627-231443, HPZPL2627-230661\)/);
assert.match(orderTwiceInList('HPZPL2627-230661', '1237968', same), /has 2 invoices/);
assert.equal(orderTwiceInList('HPZPL2627-240000', '1300001', same), null);

console.log('uc-order-check: ok');
