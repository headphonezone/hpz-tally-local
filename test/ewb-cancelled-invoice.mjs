// A portal e-Way Bill of an invoice that is CANCELLED in Tally is cancelled, not "not dispatched".   node test/ewb-cancelled-invoice.mjs
import assert from 'node:assert/strict';
import { markCancelledPortalRows } from '../lib/gst.mjs';
const rep = {
  cancelledNos: ['HPZPL2627-221409', 'HPZPL2627-300000'],
  docs: [
    { id: '552113530148', portal_only: true, voucher_number: 'HPZPL2627-221409', gsp_status: 'ACT' },            // cancelled invoice, bill still active
    { id: '111', portal_only: true, voucher_number: 'HPZPL2627-300000', gsp_status: 'CNL' },                     // cancelled invoice, bill cancelled too
    { id: '222', portal_only: true, voucher_number: 'HPZPL2627-221410', gsp_status: 'ACT' },                     // a live invoice: untouched
    { id: '333', voucher_number: 'HPZPL2627-221409' },                                                          // a Tally row (not portal-only): untouched here
  ],
};
markCancelledPortalRows(rep);
const [a, b, c, d] = rep.docs;
assert.equal(a.tally_cancelled, true); assert.match(a.cancel_note, /invoice cancelled in Tally — this e-Way Bill is still active on the GST portal/);
assert.equal(b.tally_cancelled, true); assert.equal(b.cancel_note, 'invoice cancelled in Tally');
assert.ok(!c.tally_cancelled && !c.cancel_note, 'a live invoice is untouched'); assert.ok(!d.tally_cancelled, 'only portal-only rows are matched by invoice number');
assert.doesNotThrow(() => markCancelledPortalRows({ docs: [{ portal_only: true, voucher_number: 'X' }] }), 'no cancelled list: nothing to do');
console.log('ewb-cancelled-invoice: ok');

// A bill cancelled on the portal that Tally no longer holds (the invoice got a new bill) is not "cancelled on the portal, not in Tally"; one Tally still holds live is.
{
  const { portalCancelledOnly } = await import('../lib/gst.mjs');
  const docs = [
    { id: '552113530148', gsp_status: 'CNL', portal_only: true, voucher_number: 'HPZPL2627-221409' },   // replaced by 542116371314 in Tally
    { id: '111', gsp_status: 'CNL', voucher_number: 'INV-1' },                                           // Tally still holds 111 as live
    { id: '222', gsp_status: 'CNL', tally_cancelled: true, voucher_number: 'INV-2' },                    // cancelled on both sides
    { id: '333', gsp_status: 'ACT', voucher_number: 'INV-3' },
  ];
  assert.deepEqual(portalCancelledOnly(docs).map((d) => d.id), ['111']);
  assert.deepEqual(portalCancelledOnly(null), []);
}
console.log('ewb-cancelled-invoice (replaced bill): ok');
