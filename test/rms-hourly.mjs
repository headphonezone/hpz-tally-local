// RMS Hourly Activity in the report.   node test/rms-hourly.mjs
import assert from 'node:assert/strict';
process.env.RMS_API_URL = 'https://rms.example/'; process.env.RMS_AGENT_SECRET = 'sekret';
let seen;
globalThis.fetch = async (u, o) => { seen = { u: String(u), h: o.headers }; return new Response(JSON.stringify({ date: '2026-11-28', hours: [], by_camera: [], totals: {} }), { status: 200 }); };
const rms = await import('../lib/rms.mjs');
const r = await rms.hourlyActivity('2026-11-28');
assert.equal(seen.u, 'https://rms.example/api/stock-journal-link/hourly-activity?date=2026-11-28&cameras=101%2C301%2C401');
assert.equal(seen.h['x-agent-secret'], 'sekret'); assert.equal(r.date, '2026-11-28');

const { rmsHourlyHtml, reportHtml, attention } = await import('../lib/overview.mjs');
const H = { date: '2026-11-28',
  hours: [{ hour: 9, label: '9:30AM - 10:30AM', good_return: 4, RTO: 1, RET: 2, WCID: 0, Suspense: 1, returns_opened: 8, inspections_done: 5, swaps_done: 0, godown_created: 0, godown_altered: 1 },
    { hour: 10, label: '10:30AM - 11:30AM', good_return: 0, RTO: 0, RET: 0, WCID: 0, Suspense: 0, returns_opened: 0, inspections_done: 0, swaps_done: 0, godown_created: 0, godown_altered: 0 }],
  by_camera: [{ channel: 101, name: 'D1', hours: [{ hour: 9, good_return: 3, RET: 2, WCID: 0, Suspense: 0 }, { hour: 10, good_return: 0, RET: 0, WCID: 0, Suspense: 0 }] },
    { channel: 301, name: 'D3', hours: [{ hour: 9, good_return: 1, RET: 1, WCID: 0, Suspense: 1 }, { hour: 10, good_return: 0, RET: 0, WCID: 0, Suspense: 0 }] }],
  totals: { good_return: 4, RTO: 1, RET: 2, WCID: 0, Suspense: 1, returns_opened: 8, inspections_done: 5, swaps_done: 0, godown_created: 0, godown_altered: 1 } };
const h = rmsHourlyHtml(H);
for (const x of ['RMS Hourly Activity — 28 Nov 2026 · D1, D3', '9:30AM - 10:30AM', 'Opened', 'Inspections', 'Opened per camera', '<b>8</b>', '<b>5</b>', 'D3']) assert.ok(h.includes(x), x);
assert.equal(rmsHourlyHtml(null), ''); assert.equal(rmsHourlyHtml({}), '');
const clear = { company: 'Co', from: '2026-04-01', builtAt: '2026-11-30T06:00:00.000Z', errors: {}, ewb: { overdue: 0 }, einv: { overdue: 0 }, sales: { missing: 0, errors: [] }, invoices: { counts: { missing: 0 } }, stock: { checked: true, pending: 0 }, gatewayPending: { missing: 0 } };
assert.ok(reportHtml({ ...clear, rmsHourly: H }).includes('Opened per camera'));
assert.deepEqual(attention({ ...clear, rmsHourly: { note: 'RMS is down' } }).notes, ['RMS is down']);
assert.deepEqual(attention({ ...clear, errors: { rmsHourly: 'x' } }).notes, ['Could not read RMS Hourly Activity: x']);
console.log('rms-hourly: ok');

// Service Godown aging: the RMS link, and the count as an attention line.
const sg = await rms.serviceGodownAging(10);
assert.ok(seen.u.endsWith('/api/stock-journal-link/service-godown-aging?days=10'));
assert.deepEqual(attention({ ...clear, serviceGodown: { threshold_days: 10, total: 80, over_threshold: 12, oldest_days: 41 } }).lines,
  [{ section: 'Service Godown', label: 'Not moved for more than 10 days', n: 12 }]);
assert.deepEqual(attention({ ...clear, serviceGodown: { threshold_days: 10, total: 80, over_threshold: 0, oldest_days: 9 } }), { lines: [], notes: [] });
assert.deepEqual(attention({ ...clear, serviceGodown: { note: 'RMS down' } }).notes, ['RMS down']);
console.log('service godown: ok');
