// The Generate Report PDF, mailed once a day as soon as BOTH companies — Headphone Zone and Ferrari Video — are open in Tally (any time of
// day). The app looks every minute; once both are loaded and no other job is running it builds the report, makes the PDF and mails it.
//
// Off unless REPORT_MAIL=on in .env, so only the PC it is switched on for sends (every PC gets this code). Recipients: REPORT_MAIL_TO. The mail
// server is the one the dispatch mail uses (SMTP_*). The day's state is kept in data/report-mail.json, so a restart does not mail twice.
//
// A part of the report that could not be read: tried again 10 minutes later; the third try is mailed anyway, saying which parts are missing.
// The report cannot be made or sent at all: after 3 tries one "NOT SENT" notice goes to the same people, and it keeps trying every 30 minutes.
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';

const RETRY_MS = 10 * 60e3, SLOW_RETRY_MS = 30 * 60e3, TRIES = 3, STALE_LOCK_MS = 30 * 60e3;

export const recipientsOf = (raw) => [...new Set(String(raw || '').replace(/;/g, ',').split(',').map((s) => s.trim()).filter(Boolean))];

// Which of the two companies are not loaded in Tally.
export function missingCompanies(companies) {
  const has = (re) => (companies || []).some((c) => re.test(c));
  return [...(has(/headphone\s*zone/i) ? [] : ['Headphone Zone']), ...(has(/ferrari/i) ? [] : ['Ferrari Video'])];
}

const dmy = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

// The covering note: what needs attention, as counts (the details are in the PDF).
export function mailText({ day, attention, unread = [] }) {
  const lines = attention?.lines || [], notes = attention?.notes || [];
  const body = [
    'Hi,', '', 'PFA the report.', '',
    ...(lines.length ? lines.map((l) => `- ${l.section}: ${l.label} - ${l.n}`) : [notes.length ? 'No counts to report.' : 'Nothing needs attention.']),
    ...(unread.length ? ['', 'NOTE: some parts of the report could not be read, so it is incomplete:'] : notes.length ? ['', 'Notes:'] : []),
    ...notes.map((n) => `- ${n}`),
  ];
  return { subject: `HPZ Tally Report - ${dmy(day)}${unread.length ? ' (incomplete)' : ''}`, text: body.join('\n') + '\n' };
}

export function createReportMail({ env = process.env, stateFile, today, isBusy, readCompanies, build, attentionOf, makePdf, send, sendFailure, now = () => Date.now(), log = console.log }) {
  const val = (k) => String(env[k] || '').trim();
  const enabled = val('REPORT_MAIL').toLowerCase() === 'on';
  const to = () => recipientsOf(val('REPORT_MAIL_TO'));
  const missingSettings = () => ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'REPORT_MAIL_TO'].filter((k) => !val(k));
  const lockFile = `${stateFile}.lock`;
  let state = {}, running = false, nextTry = 0, waiting = '', error = '';

  const reload = () => { try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* first run, or unreadable: keep what is in memory */ } };
  const save = () => { try { writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); renameSync(`${stateFile}.tmp`, stateFile); } catch (e) { log(`Report mail: could not save its state: ${e.message}`); } };
  // A lock file keeps a second copy of the app on this PC from sending in the same minute (one older than 30 min is a crashed run).
  const claim = () => {
    try { writeFileSync(lockFile, String(now()), { flag: 'wx' }); return true; } catch { /* held */ }
    try { if (now() - Number(readFileSync(lockFile, 'utf8')) > STALE_LOCK_MS) { writeFileSync(lockFile, String(now())); return true; } } catch { /* gone */ }
    return false;
  };
  const release = () => { try { unlinkSync(lockFile); } catch { /* gone */ } };
  reload();

  async function tick() {
    if (!enabled || running || now() < nextTry) return;
    reload();
    const day = today();
    if (state.doneDate === day) { waiting = ''; error = ''; return; }
    const unset = missingSettings();
    if (unset.length) { error = `not set up: ${unset.join(', ')} missing in .env`; return; }
    if (isBusy()) { waiting = 'waiting: another job is running'; return; }
    running = true;   // set before the first await: two ticks never overlap
    let claimed = false;
    try {
      const companies = await readCompanies();
      if (!companies) { waiting = 'waiting for Tally to be opened'; return; }
      const missing = missingCompanies(companies);
      if (missing.length) { waiting = `waiting for ${missing.join(' and ')} to be open in Tally`; return; }
      if (isBusy()) { waiting = 'waiting: another job is running'; return; }
      if (!(claimed = claim())) return;
      reload();
      if (state.doneDate === day) return;
      if (state.tryDate !== day) Object.assign(state, { tryDate: day, tries: 0 });
      waiting = 'building the report';
      const report = await build(companies);
      const unread = Object.keys(report?.errors || {});
      if (unread.length && state.tries < TRIES - 1) throw new Error(`parts could not be read: ${unread.map((k) => `${k} (${report.errors[k]})`).join('; ')}`);
      const pdf = await makePdf(report, day);
      if (!pdf) throw new Error('the PDF could not be made (it needs Microsoft Edge or Google Chrome)');
      const people = to();
      await send({ to: people, pdfPath: pdf, day, ...mailText({ day, attention: attentionOf(report), unread }) });
      Object.assign(state, { doneDate: day, lastSent: new Date(now()).toISOString(), to: people, tries: 0, incomplete: unread.length > 0 });
      save(); error = ''; waiting = '';
      log(`Report mail sent to ${people.join(', ')}${unread.length ? ` (incomplete: ${unread.join(', ')})` : ''}`);
    } catch (err) {
      error = err.message; waiting = '';
      if (state.tryDate !== day) Object.assign(state, { tryDate: day, tries: 0 });
      state.tries = (state.tries || 0) + 1;
      nextTry = now() + (state.tries < TRIES ? RETRY_MS : SLOW_RETRY_MS);
      log(`Report mail attempt ${state.tries} failed: ${err.message}`);
      if (state.tries >= TRIES && state.noticeDate !== day) {
        try { await sendFailure({ to: to(), day, reason: err.message }); state.noticeDate = day; } catch (e) { log(`Report mail: the NOT SENT notice failed too: ${e.message}`); }
      }
      save();
    } finally { running = false; if (claimed) release(); }
  }

  const status = () => {
    reload();
    return { enabled, running, to: to(), doneToday: state.doneDate === today(), lastSent: state.lastSent || null, incomplete: Boolean(state.incomplete), waiting, error };
  };
  return { tick, status };
}
