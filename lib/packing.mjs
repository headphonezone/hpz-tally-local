// Picking & Packing for the Generate Report: the numbers come from the Packing dashboard's own Apps Script web app
// (ReportApi.js in the "Packing and picking" folder), so they are exactly the dashboard's "Combined" report plus the
// hourly scans of every camera. Read-only. Needs PACKING_REPORT_URL and PACKING_REPORT_KEY in .env.

export const configured = () => Boolean(process.env.PACKING_REPORT_URL && process.env.PACKING_REPORT_KEY);

export async function fetchPackingReport(dateIso, { fetchImpl = fetch, timeoutMs = 170000 } = {}) {
  if (!configured()) throw new Error('Picking & Packing is not set up: PACKING_REPORT_URL and PACKING_REPORT_KEY are missing in .env');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso || '')) throw new Error(`bad date "${dateIso}"`);
  const u = new URL(process.env.PACKING_REPORT_URL);
  u.searchParams.set('api', 'report'); u.searchParams.set('date', dateIso); u.searchParams.set('key', process.env.PACKING_REPORT_KEY);
  const res = await fetchImpl(u, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`the Packing dashboard answered HTTP ${res.status}`);
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('the Packing dashboard returned a page, not data — add ReportApi.js to the Apps Script and deploy a NEW version of the web app'); }
  if (!j.ok) throw new Error(`the Packing dashboard: ${j.error || 'no reason given'}`);
  if (!Array.isArray(j.people) || !Array.isArray(j.cameras) || !Array.isArray(j.slots)) throw new Error('the Packing dashboard sent an unexpected answer');
  return { date: j.dateKey || dateIso, label: j.label || dateIso, slots: j.slots, totals: j.totals || {}, people: j.people, cameras: j.cameras, errors: j.errors || [] };
}
