// Picking & Packing client.   node test/packing.mjs
import assert from 'node:assert/strict';
const { configured, fetchPackingReport } = await import('../lib/packing.mjs');
delete process.env.PACKING_REPORT_URL; delete process.env.PACKING_REPORT_KEY;
assert.equal(configured(), false);
await assert.rejects(() => fetchPackingReport('2026-11-28'), /not set up/);

process.env.PACKING_REPORT_URL = 'https://script.google.com/macros/s/ABC/exec'; process.env.PACKING_REPORT_KEY = 's3cret';
assert.equal(configured(), true);
const answer = { ok: true, dateKey: '2026-11-28', label: 'Sat 28 Nov 2026', slots: ['09:30-10:30'], totals: { packed: 5, picked: 7 },
  people: [{ name: 'Ponni', role: 'Pack + Pick', packed: 5, picked: 7, total: 12, hours: 1, avg: 12, target: 40, pk: { '09:30-10:30': 5 }, kk: { '09:30-10:30': 7 } }],
  cameras: [{ camera: 'Camera 1', floor: 'First Floor', total: 5, hours: { '09:30-10:30': 5 } }], errors: [] };
let seen;
const ok = async (u, o) => { seen = u; assert.equal(o.redirect, 'follow'); return new Response(JSON.stringify(answer), { status: 200 }); };
const r = await fetchPackingReport('2026-11-28', { fetchImpl: ok });
assert.equal(seen.searchParams.get('api'), 'report'); assert.equal(seen.searchParams.get('date'), '2026-11-28'); assert.equal(seen.searchParams.get('key'), 's3cret');
assert.equal(r.people[0].name, 'Ponni'); assert.equal(r.label, 'Sat 28 Nov 2026');

await assert.rejects(() => fetchPackingReport('2026-11-28', { fetchImpl: async () => new Response('<html>Sign in</html>', { status: 200 }) }), /returned a page, not data/);
await assert.rejects(() => fetchPackingReport('2026-11-28', { fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'wrong key' }), { status: 200 }) }), /wrong key/);
await assert.rejects(() => fetchPackingReport('2026-11-28', { fetchImpl: async () => new Response('x', { status: 500 }) }), /HTTP 500/);
await assert.rejects(() => fetchPackingReport('28-11-2026', { fetchImpl: ok }), /bad date/);
console.log('packing: ok');
