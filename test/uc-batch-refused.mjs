// Which voucher made Tally refuse a batch.   node test/uc-batch-refused.mjs
import assert from 'node:assert/strict';
import { refusedVouchers } from '../lib/ucsales.mjs';
// the real reply of 2026-11-30 14:08 (40 vouchers sent, created 0)
const refused = { status: '0', error_list: [{ status: '1', data: { import_result: { created: 0, altered: 0, deleted: 0, errors: 1, exceptions: 0, vchnumber: 'HPZPL2627-219820' } } }] };
assert.deepEqual([...refusedVouchers(refused)], ['HPZPL2627-219820']);
const ok = { status: '1', data: { import_result: { created: 40, errors: 0, vchnumber: 'HPZPL2627-223971' } } };
assert.equal(refusedVouchers(ok).size, 0, 'a good batch names no culprit');
assert.equal(refusedVouchers(null).size, 0); assert.equal(refusedVouchers({ status: '0', error_list: [{}] }).size, 0);
assert.deepEqual([...refusedVouchers({ error_list: [{ data: { import_result: { vchnumber: 'A' } } }, { data: { import_result: { vchnumber: 'B' } } }] })], ['A', 'B']);
console.log('uc-batch-refused: ok');
