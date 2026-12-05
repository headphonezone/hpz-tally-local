// Closing a case on the report's "No Sales Transfer Made to HPZ": someone looked at a Ferrari Video purchase (BOE) that has no matching sale to
// Headphone Zone, decided nothing more is to be done, and wrote why. The case is kept in Supabase (table fv_sale_close_log, shared by every PC),
// and the report leaves it out from then on. Inserted, never updated: undoing a close is a deliberate act in Supabase.
import * as supa from './supabase.mjs';

export const TABLE = 'fv_sale_close_log';

// Run once in the Supabase SQL editor (the app only reads and inserts).
export const SETUP_SQL = `create table if not exists ${TABLE} (
  id bigint generated always as identity primary key,
  company text not null,
  voucher_number text not null,
  voucher_date text not null,
  boe text,
  closed_by text,
  note text not null,
  closed_at timestamptz not null default now(),
  unique (company, voucher_number, voucher_date)
);
alter table ${TABLE} enable row level security;`;

// One purchase voucher: its company, number and date (the same number can come back in another financial year).
export const keyOf = (company, number, date) => [company, number, date].join('|');

const notSetUp = (err) => /PGRST205|PGRST204|42P01|does not exist|Could not find the table/i.test(err.message || '') || err.status === 404;
const friendly = (err) => (notSetUp(err)
  ? Object.assign(new Error(`Closing cases is not set up yet: the Supabase table ${TABLE} does not exist. Run the SQL in .env.example (section "Report: closed cases") in the Supabase SQL editor once.`), { status: 503, setup: true })
  : err);

// Every closed case of this company -> Map(key -> { note, closed_by, closed_at }).
export async function readClosed(company, db = supa) {
  let rows;
  try { rows = await db.sb(`${TABLE}?select=voucher_number,voucher_date,closed_by,closed_at,note&company=eq.${encodeURIComponent(company)}&limit=5000`); }
  catch (err) { throw friendly(err); }
  return new Map(rows.map((r) => [keyOf(company, r.voucher_number, r.voucher_date), { note: r.note, closed_by: r.closed_by, closed_at: r.closed_at }]));
}

// Close one case. Returns { already }: someone closed it first — either way it is closed.
export async function closeCase({ company, number, date, boe = '', who, note }, db = supa) {
  const why = String(note || '').trim();
  if (!why) throw Object.assign(new Error('write a remark: why is this case closed?'), { status: 400 });
  try {
    await db.sb(TABLE, { method: 'POST', prefer: 'return=minimal',
      body: { company, voucher_number: String(number), voucher_date: String(date), boe: boe || null, closed_by: String(who || 'HPZ app').slice(0, 80), note: why.slice(0, 500) } });
    return { already: false };
  } catch (err) {
    if (err.status === 409) return { already: true };
    throw friendly(err);
  }
}

// The report's fvSales result without the closed cases (and the counts to match).
export function withoutClosed(fv, closed) {
  if (!fv || !Array.isArray(fv.list)) return fv;
  const list = fv.list.filter((x) => !closed.has(x.key));
  return { ...fv, list, unsold: list.length, noSale: list.filter((x) => x.kind === 'nosale').length, mismatch: list.filter((x) => x.kind === 'mismatch').length,
    closed: (fv.closed || 0) + fv.list.length - list.length };
}
