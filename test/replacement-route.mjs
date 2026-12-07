// Offline checks: where the three replacement conditions are posted from and to.   node test/replacement-route.mjs
import assert from 'node:assert/strict';
import { replacementRoute, validateNames, buildVoucher } from '../lib/stockjournal.mjs';

const X = 'KZ - Castor - Pro - Black - In-Ear Headphone';
// Replacement from Chennai: Chennai -> Def, the plain product, whatever RMS sent.
assert.deepEqual(replacementRoute('Replacement from Chennai', { fromGodown: 'Service Godown', toGodown: 'Def', unboxed: true, fromUnboxed: true }),
  { fromGodown: 'Chennai Wh -Good', toGodown: 'Def', unboxed: false, fromUnboxed: false });
// Replacement from Chennai (unboxed): Chennai -> Def, "Unboxed - <item>" taken out of Chennai, the plain item received into Def.
for (const c of ['Replacement from Chennai (unboxed)', 'Replacement from Chennai (Unboxed)', ' replacement  from chennai ( UNBOXED ) ']) {
  assert.deepEqual(replacementRoute(c), { fromGodown: 'Chennai Wh -Good', toGodown: 'Def', unboxed: false, fromUnboxed: true }, c);
}
// Replacement from Service: Service Godown -> Def; the unboxed sides stay as RMS sends them.
assert.deepEqual(replacementRoute('Replacement from Service', { fromGodown: 'Chennai Wh -Good', toGodown: 'Chennai Wh -Good', unboxed: false, fromUnboxed: false }),
  { fromGodown: 'Service Godown', toGodown: 'Def', unboxed: false, fromUnboxed: false });
assert.deepEqual(replacementRoute('Replacement from Service', { unboxed: true, fromUnboxed: true }),
  { fromGodown: 'Service Godown', toGodown: 'Def', unboxed: true, fromUnboxed: true });
// Anything else is left to RMS's route.
for (const c of ['Defective', 'Good', 'Unbox', 'Unboxed', 'Replacement', '', null, undefined]) assert.equal(replacementRoute(c), null, String(c));

// The journal itself: the unboxed one takes "Unboxed - <item>" out of Chennai and receives the plain item into Def; the plain one the plain item.
const items = new Map([[X, 'Nos'], [`Unboxed - ${X}`, 'Nos']]);
const lines = [{ item: X, fromItem: X, qty: 1 }];
const u = replacementRoute('Replacement from Chennai (unboxed)');
const vu = await validateNames(lines, u.unboxed, u.fromUnboxed, items);
assert.ok(vu.ok);
assert.deepEqual([vu.lines[0].from, vu.lines[0].to], [`Unboxed - ${X}`, X]);
const p = replacementRoute('Replacement from Chennai');
const vp = await validateNames(lines, p.unboxed, p.fromUnboxed, items);
assert.deepEqual([vp.lines[0].from, vp.lines[0].to], [X, X]);
const v = buildVoucher({ voucherNumber: 'RMS-1', date: new Date(2026, 11, 7), fromGodown: p.fromGodown, toGodown: p.toGodown, unboxed: p.unboxed, narration: 'KZA1', lines: vp.lines });
const json = JSON.stringify(v);
assert.ok(json.includes('Chennai Wh -Good') && json.includes('"Def"') || json.includes('Def'), 'godowns on the voucher');
assert.ok(!json.includes('Service Godown'), 'nothing is taken from the Service Godown');
console.log('replacement-route: ok');
