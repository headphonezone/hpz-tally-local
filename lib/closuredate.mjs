// A Material Out can never be dated before the Material In of the same unit. When the sheet's closure date is, the usual cause is a
// day/month swap: "5/12/2026" typed as 5 December is read as 12 May. All dates here are Tally's YYYYMMDD.

const pad = (n) => String(n).padStart(2, '0');
const fmt = (ymd) => {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+ymd.slice(4, 6) - 1];
  return `${+ymd.slice(6, 8)}-${m}-${ymd.slice(0, 4)}`;
};
export const niceDate = fmt;

// 20260512 -> 20261205. null when it cannot be a swap: the day is above 12 (it was never a month), or day == month (nothing changes).
export function swapDayMonth(ymd) {
  const y = +ymd.slice(0, 4), m = +ymd.slice(4, 6), d = +ymd.slice(6, 8);
  if (d > 12 || d === m) return null;
  return `${y}${pad(d)}${pad(m)}`;   // new month = old day, new day = old month (m <= 12, so always a real day)
}

export const todayIST = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replace(/-/g, '');

// What to do with a row whose closure date is `date` and whose Material In is dated `miDate`:
//   null                         the date is fine (on or after the Material In)
//   { date, from, why }          swapped day/month fits (not before the Material In, not in the future): post with `date`
//   { blocked }                  too early and a swap does not fix it: do not post
export function checkClosureDate(date, miDate, today = todayIST()) {
  if (!date || !miDate || date >= miDate) return null;
  const swapped = swapDayMonth(date);
  if (swapped && swapped >= miDate && swapped <= today) {
    return { date: swapped, from: date, why: `the sheet's closure date ${fmt(date)} is before the Material In (${fmt(miDate)}) — looks like day and month swapped, so it is posted as ${fmt(swapped)}` };
  }
  return { blocked: `closure date ${fmt(date)} is before the Material In (${fmt(miDate)})${swapped ? ` and ${fmt(swapped)} does not fit either` : ''} — correct the date in the sheet` };
}
