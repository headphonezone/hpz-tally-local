// The daily Generate Report mail: waits for both companies, sends once, retries, survives a restart.   node test/report-mail.mjs
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReportMail, missingCompanies, mailText, recipientsOf } from '../lib/reportmail.mjs';

const HZ = 'Headphone Zone Pvt Ltd Chennai - (from 1-Apr-26)', FV = 'Ferrari Video Chennai - (from 1-Apr-26)';
assert.deepEqual(missingCompanies([HZ, FV, 'Crimson']), []);
assert.deepEqual(missingCompanies([HZ]), ['Ferrari Video']);
assert.deepEqual(missingCompanies([]), ['Headphone Zone', 'Ferrari Video']);
assert.deepEqual(recipientsOf(' a@x.com; b@x.com,a@x.com '), ['a@x.com', 'b@x.com']);
const t = mailText({ day: '2026-12-03', attention: { lines: [{ section: 'E-Invoice', label: 'Not dispatched / not cancelled', n: 2 }], notes: [] } });
assert.equal(t.subject, 'HPZ Tally Report - 03/12/2026'); assert.match(t.text, /- E-Invoice: Not dispatched \/ not cancelled - 2/);
assert.match(mailText({ day: '2026-12-03', attention: { lines: [], notes: [] } }).text, /Nothing needs attention/);
assert.match(mailText({ day: '2026-12-03', attention: { lines: [], notes: ['Could not read x'] }, unread: ['x'] }).subject, /incomplete/);

const ENV = { REPORT_MAIL: 'on', REPORT_MAIL_TO: 'a@x.com', SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASSWORD: 'p' };
function rig(extra = {}) {
  const w = { day: '2026-12-03', clock: 1e12, busy: false, companies: [HZ], errors: {}, fail: null, sent: [], notices: [], built: 0,
    file: join(mkdtempSync(join(tmpdir(), 'rm-')), 'report-mail.json'), env: { ...ENV, ...extra } };
  w.make = () => createReportMail({ env: w.env, stateFile: w.file, today: () => w.day, now: () => w.clock, log: () => {},
    isBusy: () => w.busy, readCompanies: async () => w.companies,
    build: async () => { w.built++; return { errors: { ...w.errors } }; },
    attentionOf: () => ({ lines: [], notes: [] }),
    makePdf: async () => 'x.pdf',
    send: async (m) => { if (w.fail) throw new Error(w.fail); w.sent.push(m); },
    sendFailure: async (m) => { w.notices.push(m); } });
  return w;
}
const later = (w, min) => { w.clock += min * 60e3; };

// off unless switched on; says what is missing
{ const w = rig({ REPORT_MAIL: '' }); w.companies = [HZ, FV]; await w.make().tick(); assert.equal(w.built, 0); }
{ const w = rig({ REPORT_MAIL_TO: '' }); w.companies = [HZ, FV]; const m = w.make(); await m.tick(); assert.equal(w.built, 0); assert.match(m.status().error, /REPORT_MAIL_TO/); }

// waits for Tally, for both companies and for other jobs; then sends once a day, also across a restart
{
  const w = rig(), m = w.make();
  w.companies = null; await m.tick(); assert.match(m.status().waiting, /Tally to be opened/);
  w.companies = [HZ]; await m.tick(); assert.match(m.status().waiting, /Ferrari Video/); assert.equal(w.built, 0);
  w.companies = [HZ, FV]; w.busy = true; await m.tick(); assert.equal(w.built, 0);
  w.busy = false; await m.tick(); assert.equal(w.sent.length, 1); assert.deepEqual(w.sent[0].to, ['a@x.com']); assert.equal(m.status().doneToday, true);
  await m.tick(); await w.make().tick(); assert.equal(w.sent.length, 1, 'once a day, even after a restart');
  w.day = '2026-12-04'; later(w, 1); await m.tick(); assert.equal(w.sent.length, 2, 'next day again');
}
// two ticks at once build only once
{ const w = rig(), m = w.make(); w.companies = [HZ, FV]; await Promise.all([m.tick(), m.tick()]); assert.equal(w.built, 1); assert.equal(w.sent.length, 1); }

// an unread part: retried after 10 minutes; the third try is mailed anyway, marked incomplete
{
  const w = rig(), m = w.make(); w.companies = [HZ, FV]; w.errors = { sales: 'Unicommerce down' };
  await m.tick(); assert.equal(w.sent.length, 0); assert.match(m.status().error, /Unicommerce down/);
  later(w, 5); await m.tick(); assert.equal(w.built, 1, 'not before 10 minutes');
  later(w, 6); await m.tick(); assert.equal(w.built, 2); assert.equal(w.sent.length, 0);
  later(w, 11); await m.tick(); assert.equal(w.sent.length, 1); assert.match(w.sent[0].subject, /incomplete/); assert.equal(w.notices.length, 0);
}
// it cannot be sent: after 3 tries ONE notice, then every 30 minutes until it works
{
  const w = rig(), m = w.make(); w.companies = [HZ, FV]; w.fail = 'smtp down';
  await m.tick(); later(w, 11); await m.tick(); later(w, 11); await m.tick();
  assert.equal(w.notices.length, 1); later(w, 11); await m.tick(); assert.equal(w.built, 3, 'now only every 30 minutes');
  later(w, 20); await m.tick(); assert.equal(w.built, 4); assert.equal(w.notices.length, 1);
  w.fail = null; later(w, 31); await m.tick(); assert.equal(w.sent.length, 1); assert.equal(m.status().doneToday, true);
}
console.log('report-mail: ok');
