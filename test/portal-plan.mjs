// portalPlan: the normal rule vs force / only (Generate Report pulls its 2 days fresh).   node test/portal-plan.mjs
import assert from 'node:assert/strict';
process.env.SUPABASE_URL = 'https://x.example'; process.env.SUPABASE_SERVICE_KEY = 'k';
// 28 and 29 Nov were pulled AFTER they ended (complete); 30 Nov was pulled while it was still running.
const saved = [{ check_date: '2026-11-28', checked_at: '2026-11-29T03:00:00Z' }, { check_date: '2026-11-29', checked_at: '2026-11-30T03:00:00Z' }, { check_date: '2026-11-30', checked_at: '2026-11-30T06:40:00Z' }];
globalThis.fetch = async () => new Response(JSON.stringify(saved), { status: 200 });
const { portalPlan } = await import('../lib/gst.mjs');
const normal = await portalPlan('2026-11-28', '2026-11-30');
assert.deepEqual(normal.toFetch, ['2026-11-30'], 'normal rule: only the day not pulled complete');
const forced = await portalPlan('2026-11-28', '2026-11-30', { force: true });
assert.deepEqual(forced.toFetch, ['2026-11-28', '2026-11-29', '2026-11-30'], 'force: every day of the range');
const two = await portalPlan('2026-11-28', '2026-11-30', { force: true, only: ['2026-11-28', '2026-11-30'] });
assert.deepEqual(two.toFetch, ['2026-11-28', '2026-11-30'], 'force + only: just those 2 days — the Sunday between is not pulled');
const onlyNormal = await portalPlan('2026-11-28', '2026-11-30', { only: ['2026-11-28', '2026-11-30'] });
assert.deepEqual(onlyNormal.toFetch, ['2026-11-30']);
assert.deepEqual(two.days, ['2026-11-28', '2026-11-29', '2026-11-30']);
console.log('portal-plan: ok');
