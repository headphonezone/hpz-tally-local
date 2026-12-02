// portalPlan: the normal rule vs refreshDaily / only (Generate Report pulls its 2 days again at most once a day).   node test/portal-plan.mjs
import assert from 'node:assert/strict';
process.env.SUPABASE_URL = 'https://x.example'; process.env.SUPABASE_SERVICE_KEY = 'k';
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const shift = (iso, n) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)).toISOString().slice(0, 10);
const T = istToday(), D1 = shift(T, -3), D2 = shift(T, -2), D3 = shift(T, -1);
// D1 pulled the day after it ended (complete), D2 pulled TODAY (complete), D3 pulled while still running (not complete)
let saved = [{ check_date: D1, checked_at: `${shift(D1, 1)}T09:00:00Z` }, { check_date: D2, checked_at: `${T}T01:00:00Z` }, { check_date: D3, checked_at: `${D3}T08:00:00Z` }];
globalThis.fetch = async () => new Response(JSON.stringify(saved), { status: 200 });
const { portalPlan } = await import('../lib/gst.mjs');
assert.deepEqual((await portalPlan(D1, D3)).toFetch, [D3], 'normal rule: only the day not pulled complete');
assert.deepEqual((await portalPlan(D1, D3, { refreshDaily: true })).toFetch, [D1, D3], 'refreshDaily: also a day whose last pull was before today; D2 (pulled today) is not pulled again');
assert.deepEqual((await portalPlan(D1, D3, { refreshDaily: true, only: [D1, D3] })).toFetch, [D1, D3], 'only: just those days');
assert.deepEqual((await portalPlan(D1, D3, { refreshDaily: true, only: [D2] })).toFetch, [], 'a second report the same day pulls nothing');
assert.deepEqual((await portalPlan(D1, D3, { only: [D1, D3] })).toFetch, [D3]);
saved = [];   // never pulled
assert.deepEqual((await portalPlan(D1, D3, { refreshDaily: true, only: [D1, D3] })).toFetch, [D1, D3], 'never pulled: pulled');
const { vanishedBills } = await import('../lib/gst.mjs');
const had = [{ ewb_no: '1', gsp_status: 'ACT' }, { ewb_no: '2', gsp_status: 'ACT' }, { ewb_no: '3', gsp_status: 'CNL' }];
assert.deepEqual(vanishedBills(had, [{ ewbNo: 1 }]).map((s) => s.ewb_no), ['2'], 'saved active, not listed now = cancelled; already-cancelled ones are left');
assert.deepEqual(vanishedBills(had, []), [], 'an empty portal answer proves nothing');
assert.deepEqual(vanishedBills(had, [{ ewbNo: '1' }, { ewbNo: '2' }]), []);
console.log('portal-plan: ok');
