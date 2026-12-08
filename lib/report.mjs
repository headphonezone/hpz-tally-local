import { fetchBook } from './feed.mjs';
import { activeCompany, vouchersOfType, voucherNumbersOfType } from './tally.mjs';
import { checkClosureDate, swapDayMonth } from './closuredate.mjs';

// The closed WCIDs come from the warranty sheet only ('live' / 'old' workbook). The Tally app no longer
// builds from RMS's closed-WCID list (dropped 2026-12-03): from RMS it takes only the replacements, applied
// afterwards from RMS Movement of Stock (lib/replacements.mjs, server.mjs applyRmsReplacements).

// Sheet WCID == Material In VoucherNumber, exactly. The Out is <WCID>_MO.
//
// Three fetches, deliberately different shapes, because full-financial-year
// requests hang Tally:
//   Material Out  - numbers only, WHOLE company. This is the duplicate guard,
//                   and a date window would break it: an Out dated outside the
//                   window reads as missing and the voucher gets created twice.
//                   Numbers-only keeps it cheap enough not to need one.
//   Material In   - numbers only, whole company, to tell "does not exist" apart
//                   from "exists but outside the window".
//   Material In   - full detail, windowed. This is the expensive fetch, so it
//                   is the one that gets bounded.

export const LOOKBACK_MONTHS = 3;

// A unit is received before it is dispatched, so the Material In window has to
// start earlier than the sheet's closure-date window. Three months of lookback.
export function lookbackFrom(yyyymmdd, months = LOOKBACK_MONTHS) {
  const s = String(yyyymmdd);
  const d = new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)));
  d.setUTCMonth(d.getUTCMonth() - months);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

// `tally`: the gateway reads, swappable so a test can build a report without TallyPrime.
export async function buildReport({ book = 'live', from, to, today } = {}, tally = { activeCompany, vouchersOfType, voucherNumbersOfType }, feed = fetchBook) {
  const startedAt = Date.now();
  if (!from || !to) throw new Error('a from and to date are required');

  const miFrom = lookbackFrom(from);

  // The sheet lives on Google, so it can run alongside. The Tally calls must
  // not: overlapping requests wedge the gateway.
  if (book !== 'live' && book !== 'old') throw new Error(`unknown source "${book}": choose the live or old warranty sheet workbook`);
  const sheetPromise = feed(book, { from, to });
  // The sheet can fail while Tally is still being read: an unawaited rejection would end the process. It
  // is still thrown below, where the feed is awaited.
  sheetPromise.catch(() => {});

  const company = await tally.activeCompany();
  const miDetailed = await tally.vouchersOfType('Material In', { withInventory: true, from: miFrom, to });
  const miAllNumbers = await tally.voucherNumbersOfType('Material In');
  const moNumbers = await tally.voucherNumbersOfType('Material Out');
  let sheet = await sheetPromise;

  // A closure date typed 5/12/2026 and read as 12 May is not in a December window, so the row would never be seen. The year's rows are
  // read once more; the ones whose day/month swap lands in this window (and whose Material In is there) join the report below.
  const wideFrom = financialYearStart(from);
  let dateNote = '';
  const swapCandidates = new Set();
  if (wideFrom < from) {
    try {
      const have = new Set(sheet.map((r) => r.WCID));
      for (const r of await feed(book, { from: wideFrom, to })) {
        const sw = r.tallyDate && r.tallyDate < from && swapDayMonth(r.tallyDate);
        if (sw && sw >= from && sw <= to && !have.has(r.WCID)) { sheet.push(r); swapCandidates.add(r.WCID); have.add(r.WCID); }
      }
    } catch (err) { dateNote = `Could not look for closure dates with day and month swapped (${err.message}).`; }
  }

  const inByNumber = new Map(miDetailed.map((v) => [v.voucherNumber, v]));
  const inAnywhere = new Set(miAllNumbers);
  const existingOut = new Set(moNumbers);

  const rows = sheet.map((r) => {
    const mi = inByNumber.get(r.WCID);
    const moNumber = `${r.WCID}_MO`;
    // Copy the item from the Material In, never the sheet's Product column:
    // it is a display name that matches the Tally SKU in a minority of rows.
    const item = mi?.inventoryIn?.[0];

    const row = {
      wcid: r.WCID,
      source: r.SRC,
      sheetDate: r.RDATE,
      tallyDate: r.tallyDate,
      sheetEmail: r.EMAIL,
      customer: r.NAME,
      sheetProduct: r.PROD,
      moNumber,
      status: 'ready',
      reason: '',
      mi: mi && {
        date: mi.date,
        party: mi.party,
        narration: mi.narration,
        stockItem: item?.stockItem || '',
        qty: item?.actualQty || '',
        godown: item?.godown || '',
        batchName: item?.batchName || '',
      },
    };

    if (existingOut.has(moNumber)) {
      if (swapCandidates.has(r.WCID)) return null;
      row.status = 'done';
    } else if (!mi) {
      row.status = 'blocked';
      row.reason = inAnywhere.has(r.WCID)
        ? `Material In ${r.WCID} exists but is dated outside the ${LOOKBACK_MONTHS}-month lookback — widen the date range`
        // A unit received in the previous financial year has its Material In in
        // the previous company, which this one cannot see.
        : `no Material In numbered ${r.WCID} in this company`;
    } else if (!r.tallyDate) {
      row.status = 'blocked';
      row.reason = `closure date will not parse: "${r.RDATE || '(empty)'}"`;
    } else if (!item?.stockItem) {
      row.status = 'blocked';
      row.reason = 'Material In carries no stock item to copy';
    } else {
      // Never post a Material Out dated before its Material In: a swapped day/month is put right, anything else is held back.
      const fx = checkClosureDate(r.tallyDate, mi.date, today);
      if (fx?.date) { row.tallyDate = fx.date; row.dateFixed = { from: r.tallyDate, to: fx.date }; row.reason = fx.why; }
      else if (fx?.blocked) { row.status = 'blocked'; row.reason = fx.blocked; }
    }
    // Only for a row found by the swap search: if the swap does not hold up, the row was never in this window.
    if (swapCandidates.has(r.WCID) && !row.dateFixed) return null;
    return row;
  }).filter(Boolean);

  const counts = { ready: 0, done: 0, blocked: 0 };
  for (const r of rows) counts[r.status]++;

  return {
    builtAt: new Date().toISOString(),
    tookMs: Date.now() - startedAt,
    company,
    book,
    range: { from, to, materialInFrom: miFrom },
    counts,
    totals: {
      sheetRows: sheet.length,
      materialIn: miDetailed.length,
      materialInAll: inAnywhere.size,
      materialOut: existingOut.size,
    },
    dateNote,
    rows,
  };
}

// 1 April of the financial year that `ymd` falls in.
function financialYearStart(ymd) {
  const y = +String(ymd).slice(0, 4), m = +String(ymd).slice(4, 6);
  return `${m < 4 ? y - 1 : y}0401`;
}
