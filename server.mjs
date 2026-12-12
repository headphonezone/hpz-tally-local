// Must stay the first import: it loads .env before lib/tally.mjs reads its URL at load time.
import './lib/env.mjs';

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { appendFileSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { startSelfUpdate } from './lib/selfupdate.mjs';
import { ping, activeCompany, loadedCompanies, listGodowns, listStockItemNames, listStockItemsWithAliases, addStockItemAliases, voucherNumbersOfType, importVouchers, importMasters, existingLedgers, allLedgerNamesByLower, creditNoteItems, readCreditNote, readSalesVouchersBatch, salesWithParty, readSaleFull } from './lib/tally.mjs';
import * as fvsale from './lib/fvsale.mjs';
import * as packing from './lib/packing.mjs';
import * as cn from './lib/creditnote.mjs';
import * as cnStore from './lib/cnstore.mjs';
import * as uc from './lib/uc.mjs';
import * as ucsales from './lib/ucsales.mjs';
import { itemIndex, resolveLineItem } from './lib/itemmatch.mjs';
import * as ucStore from './lib/ucstore.mjs';
import { buildReport } from './lib/report.mjs';
import { createMaterialOut } from './lib/create.mjs';
import { applyReplacements } from './lib/replacements.mjs';
import { stockItemUnits, withCompany } from './lib/tally.mjs';
import { reportToXlsx, creditNoteReportToXlsx, gstReportToXlsx, missingInvoiceToXlsx, tableToXlsx, xlsxToPdfHtml } from './lib/excel.mjs';
import * as gst from './lib/gst.mjs';
import * as dmail from './lib/dispatchmail.mjs';
import * as mi from './lib/missing.mjs';
import * as pu from './lib/purchase.mjs';
import * as hzp from './lib/hzpurchase.mjs';
import * as cod from './lib/cod.mjs';
import { journalsInRange, ledgersBillWise, billsInRange } from './lib/tally.mjs';
import { indexInvoices, indexNewRefJournals, keyOf as billKey, invoiceBillType, scanWindows } from './lib/billref.mjs';
import * as gw from './lib/gateway.mjs';
import * as ov from './lib/overview.mjs';
import * as shopify from './lib/shopify.mjs';
import { salesNumbersInRange, companyPeriod, stockJournalsInRange } from './lib/tally.mjs';
import * as sj from './lib/stockjournal.mjs';
import * as store from './lib/sjstore.mjs';
import * as rms from './lib/rms.mjs';
import { gstView, cnView, miView, moView } from './lib/exportview.mjs';
import { S, runAs, anyUser, allSlots, jobOwner, currentUser, pruneIdle } from './lib/userstate.mjs';
import { createReportMail } from './lib/reportmail.mjs';
import * as fvclose from './lib/fvclose.mjs';
import * as receipts from './lib/receipts.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7654);

// Voucher numbers (RMS-N) come from Tally, per company: one past the highest RMS-N among the open
// company's Stock Journals. Tally holds every voucher that exists, so this stays right even if this
// app's local store is lost or someone posts or deletes an RMS voucher by hand. See nextVoucher().

// Each person's fetched lists and running jobs (report, job, cnReport, ucJob, codReport, ...) are not variables
// here: they are S.<name>, kept per signed-in person in lib/userstate.mjs.

let lastSeen = { tallyUp: false, openCompany: null, companies: [], period: null };

// A Stock Journal posting holds Tally for several requests in a row. Material Out and Stock
// Journal share this one busy check, so neither side — nor the status poll — can overlap the
// other on the gateway. Overlapping requests wedge Tally.
let sjBusy = false;
let cnBusy = false;   // the same rule for Credit Notes: a preview or a posting holds the gateway
let ucBusy = false;   // and for Unicommerce Sales
// A whole build or create job of any person counts as busy too (jobRunning, below).
// The scheduled BlueDart check holds the gateway while it reads Tally.
let gstAutoBusy = false;
let dmBusy = false;   // the daily dispatch mail, while it reads Tally and the portal check re-reads it
// Missing Invoice: miBusy only while it reads Tally — the Unicommerce lookups after that leave Tally free.
let miBusy = false;
let piBusy = false;   // Purchase Import: a BOE lookup or a posting holds the gateway
let pgBusy = false;   // Payment Gateway: only while it reads the journals from Tally
let rpBusy = false;   // Generate Report: only while it reads Tally (its Unicommerce and Supabase steps leave Tally free)

// Tally takes one job at a time, whoever asked for it: any person's running job makes it busy.
const jobRunning = (s) => Boolean(s.job?.running || s.cnJob?.running || s.ucJob?.running
  || s.gstJob.ewb?.running || s.gstJob.einv?.running || s.codJob?.running || s.minJob?.running);
const tallyBusy = () => Boolean(sjBusy || cnBusy || ucBusy || gstAutoBusy || dmBusy || miBusy || piBusy || pgBusy || rpBusy || anyUser(jobRunning));

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = (req, limit = 5e6) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > limit) req.destroy(); });
  req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
  req.on('error', reject);
});

async function startBuild(book, from, to) {
  S.job = { type: 'build', running: true, done: 0, total: 0, message: 'Reading sheet and Tally…', error: '' };
  try {
    S.report = await buildReport({ book, from, to });
    await applyRmsReplacements(S.report);
    S.job = { type: 'build', running: false, message: `Built in ${(S.report.tookMs / 1000).toFixed(1)}s`, error: '' };
  } catch (err) {
    S.job = { type: 'build', running: false, message: '', error: err.message };
  }
}

// A replaced WCID's Material Out is the unit actually sent, from the godown it left (RMS Movement of
// Stock knows which). Without the RMS link nothing can be known about replacements, so the report says
// so instead of silently posting every WCID as its own product.
async function applyRmsReplacements(report) {
  const open = report.rows.filter((r) => r.status !== 'done');
  if (!open.length) return;
  if (!rms.configured()) { report.replacementNote = 'RMS link not configured: replacements not checked'; return; }
  const { replacements = [], awaiting = [] } = await rms.replacementOuts(open.map((r) => r.wcid));
  const units = replacements.length ? await stockItemUnits() : new Map();
  const n = applyReplacements(report, { replacements, awaiting, units, alias: (name) => store.getAlias(name) });
  report.replacementNote = n ? `${replacements.length} replacement(s) from RMS, ${awaiting.length} waiting for their RMS entry` : '';
}

async function startCreate(wcids) {
  if (!S.report) throw new Error('build the report first');
  const wanted = new Set(wcids);
  const rows = S.report.rows.filter((r) => wanted.has(r.wcid));
  S.job = { type: 'create', running: true, done: 0, total: rows.length, message: 'Creating vouchers…', error: '' };
  try {
    const result = await createMaterialOut(rows, {
      report: S.report,
      onProgress: ({ done, total }) => { S.job.done = done; S.job.total = total; },
    });
    // Reflect the new vouchers so a created row cannot be submitted twice.
    const created = new Set(result.results.filter((r) => r.created).map((r) => r.wcid));
    for (const row of S.report.rows) {
      if (created.has(row.wcid)) { row.status = 'done'; row.reason = ''; }
    }
    // A replacement's Material Out goes back to RMS (its entry and the warehouse's Sent to customer scan).
    // The voucher is already confirmed in Tally, so a failure here is shown, never undone.
    for (const row of S.report.rows) {
      if (!created.has(row.wcid) || !row.replacement?.movementId) continue;
      try {
        await rms.replacementOutRecord(row.replacement.movementId, row.moNumber);
        row.replacement.materialOutNo = row.moNumber;
      } catch (err) {
        row.reason = `Material Out created; RMS not updated: ${err.message}`;
      }
    }
    S.report.counts = { ready: 0, done: 0, blocked: 0 };
    for (const r of S.report.rows) S.report.counts[r.status]++;
    S.job = { type: 'create', running: false, message: `Created ${result.created}, failed ${result.failed}`, error: '', result };
  } catch (err) {
    S.job = { type: 'create', running: false, message: '', error: err.message };
  }
}

// --- Stock Journal ------------------------------------------------------------------------

const REF_TYPES = ['RET', 'WCID', 'ORDER_ID'];
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// RMS write-back. The voucher is already confirmed in Tally by this point, so a failure here must
// not undo or hide the posting: it is recorded against the journal and can be retried.
async function syncToRms(journalId, voucherNumber, godown, entries) {
  const rmaNumbers = [...new Set(entries.map((e) => e.rma_number).filter(Boolean))];
  // A reference that is not in RMS has no RMA number: RMS matches it by ref no. on its Movement of
  // Stock entry, so that entry stops showing as Pending too.
  const references = [...new Set(entries.map((e) => e.reference).filter(Boolean))];
  if (!rmaNumbers.length && !references.length) { store.markSynced(journalId, false, 'nothing to record'); return { synced: false, error: 'nothing to record' }; }
  try {
    const r = await rms.record(voucherNumber, godown, rmaNumbers, references);
    const error = r.missing?.length ? `RMS did not find: ${r.missing.join(', ')}` : '';
    store.markSynced(journalId, !error, error);
    return { synced: !error, updated: r.updated, error };
  } catch (err) {
    store.markSynced(journalId, false, err.message);
    return { synced: false, error: err.message };
  }
}

// --- Stock item names: Tally's list, and the choices made when RMS spells an item differently -----------
// Posting accepts a name that is Tally's exactly or differs by whitespace only (sj.validateNames). Anything
// else is "name not matched": the operator picks the Tally item (the pencil on the item name), the choice is
// saved (RMS name -> Tally name), and from then on it is applied whenever the RMS name is not a Tally item.
const wsNorm = (s) => String(s).replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();   // ignores case and spacing around hyphens (Tally has "Unboxed -KZ - ...")
let sjItemCache = null;   // { at, company, names: Set, byNorm: Map } — kept 5 min, so the picker answers at once
async function sjTallyItems({ inJob = false } = {}) {
  if (sjItemCache && Date.now() - sjItemCache.at < 300e3 && sjItemCache.company === lastSeen.openCompany) return sjItemCache;
  if (!inJob && tallyBusy()) throw Object.assign(new Error('Tally is busy with another job — try again in a moment'), { status: 409 });
  const ctx = await ucTallyContext();
  const names = new Set(await listStockItemNames());
  sjItemCache = { at: Date.now(), company: ctx.company, names, byNorm: new Map([...names].map((n) => [wsNorm(n), n])), unboxed: [...names].filter((n) => /^\s*unboxed\b/i.test(n)) };
  return sjItemCache;
}
const sjResolveItem = (items, name) => (items.names.has(name) ? name : items.byNorm.get(wsNorm(name)) || null);
function sjEffectiveItem(items, rmsName) {
  const own = sjResolveItem(items, rmsName);
  if (own) return { item: own, ok: true, aliased: false };
  const choice = store.getAlias(rmsName);
  const via = choice && sjResolveItem(items, choice);
  return via ? { item: via, ok: true, aliased: true } : { item: rmsName, ok: false, aliased: false };
}

// --- Is a Movement of Stock entry already in Tally? --------------------------------------------------
// An entry is (RET reference, item). It is IN TALLY when a live Stock Journal's narration names the RET and
// the journal brings that item in (as the item itself or as "Unboxed - <item>"). The app's own history
// cannot answer this: journals posted from another PC or by hand are not in it (2026-10-24: 17 of 20 Unbox
// entries RMS still listed were already RMS-2..RMS-18 from another PC, and 3 were in hand-made journal 1621).
// Read from the start of the financial year, a month at a time; kept 90 s so a refresh is not a Tally read.
const sjKey = (s) => String(s || '').replace(/^\s*Unboxed\s*-\s*/i, '').replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
let sjIndexCache = null;   // { at, company, journals } — the whole financial year, as last combined
let sjOldCache = null;     // { at, company, upTo, journals } — the months well behind today, kept 45 min and re-read in the background every 20 (sjWarm)
const SJ_RECENT_DAYS = 7, SJ_RECENT_DAYS_FRESH = 31;
const addDaysYmd = (y, n) => { const d = new Date(Date.UTC(+y.slice(0, 4), +y.slice(4, 6) - 1, +y.slice(6, 8) + n)); return d.toISOString().slice(0, 10).replace(/-/g, ''); };
// Reading a whole year of Stock Journals took ~6 s, at every refresh and after every posting. Journals older than
// a week are kept for 30 min and only the recent days are read again (a month for the check just before posting,
// so a hand-made journal dated a few weeks back is still seen). 2026-10-24: the list was slow.
async function sjTallyIndex({ fresh = false, refreshOld = false } = {}) {
  const ctx = await ucTallyContext();   // Tally up, a company open, period covers today
  if (!fresh && sjIndexCache && sjIndexCache.company === ctx.company && Date.now() - sjIndexCache.at < 20e3) return sjIndexCache.journals;
  const today = gst.istToday().replace(/-/g, '');
  const fy = `${+today.slice(4, 6) >= 4 ? today.slice(0, 4) : +today.slice(0, 4) - 1}0401`;
  const recentFrom = (() => { const r = addDaysYmd(today, -(fresh ? SJ_RECENT_DAYS_FRESH : SJ_RECENT_DAYS)); return r > fy ? r : fy; })();
  const oldTo = addDaysYmd(recentFrom, -1);
  let old = [];
  if (oldTo >= fy) {
    const ok = sjOldCache && sjOldCache.company === ctx.company && Date.now() - sjOldCache.at < 45 * 60e3 && sjOldCache.upTo >= oldTo && !refreshOld;
    if (!ok) sjOldCache = { at: Date.now(), company: ctx.company, upTo: oldTo, journals: (await stockJournalsInRange(fy, oldTo)).filter((j) => !j.cancelled) };
    old = sjOldCache.journals.filter((j) => j.date <= oldTo);
  }
  const recent = (await stockJournalsInRange(recentFrom, today)).filter((j) => !j.cancelled);
  const journals = [...old, ...recent];
  sjIndexCache = { at: Date.now(), company: ctx.company, journals };
  return journals;
}
// An entry is already in Tally when a journal names its ref and brings its product INTO the same godown. The
// godown matters: one unit can rightly have several journals — Service → Def as Defective, then Def → Chennai
// as Repaired — and only a second journal into the same godown would double the stock.
function sjInTally(journals, entry, toGodown) {
  const want = sjKey(entry.item);
  const into = wsNorm(toGodown || '');
  const found = [], refOnly = [];
  for (const j of journals) {
    if (!sj.narrationNames(j.narration, entry.reference)) continue;
    const row = { voucher: j.no, date: j.date };
    const lines = j.ins || j.items.map((item) => ({ item, godown: '' }));
    const same = lines.some((l) => sjKey(l.item) === want && (!into || !l.godown || wsNorm(l.godown) === into));
    (same ? found : refOnly).push(row);
  }
  return { found, refOnly };
}
// The person who imports in Tally may rename the item, so the journal names the RET but not the RMS item name (2026-11-04:
// RET77031 was RMS-28 under the full Tally name, and the entry kept showing as new). An entry whose name is not a Tally
// item is therefore taken as posted when a journal for its RET has a line into the same godown that no other entry of
// that RET accounts for — one such line per entry, so a RET with two unnamed items needs two lines.
function sjClaimByRef(batches, journals) {
  const pool = new Map();   // ref|godown -> unclaimed journal lines still available
  const all = [];
  for (const b of batches) for (const g of b.groups) for (const e of g.entries) all.push(e);
  for (const e of all) {
    if (e.nameOk || e.inTally.length || !e.refOnly.length) continue;
    const key = `${e.reference}|${wsNorm(e._into || '')}`;
    if (!pool.has(key)) {
      const claimed = new Set(all.filter((x) => x.reference === e.reference).map((x) => sjKey(x.item)));
      const into = wsNorm(e._into || '');
      const lines = [];
      for (const j of journals) {
        if (!sj.narrationNames(j.narration, e.reference)) continue;
        for (const l of j.ins || j.items.map((item) => ({ item, godown: '' }))) {
          if (claimed.has(sjKey(l.item))) continue;
          if (into && l.godown && wsNorm(l.godown) !== into) continue;
          lines.push({ voucher: j.no, date: j.date });
        }
      }
      pool.set(key, lines);
    }
    const line = pool.get(key).shift();
    if (line) { e.inTally = [line]; e.refOnly = []; e.matchedByRef = true; }
  }
  for (const e of all) delete e._into;
}
// Adds `inTally` ([{voucher,date}]) and `refOnly` (the RET is in a journal, but for other items) to every entry.
async function sjAnnotateBatches(batches, { fresh = false } = {}) {
  if (tallyBusy()) return { checked: false, why: 'Tally is busy with another job — refresh in a moment' };
  sjBusy = true;
  try {
    const journals = await sjTallyIndex({ fresh });
    const items = await sjTallyItems({ inJob: true });
    for (const b of batches) for (const g of b.groups) for (const e of g.entries) {
      // The name Tally knows: the RMS name itself, or the saved choice. Shown, checked and posted under it.
      const ef = sjEffectiveItem(items, e.item);
      e.rms_item = e.item; e.item = ef.item; e.nameOk = ef.ok; e.aliased = ef.aliased;
      // An Unbox case is posted INTO "Unboxed - <item>": if that item does not exist (the RMS name is already an
      // "Unboxed - ..." item, so it would be "Unboxed - Unboxed - ..."), it cannot be posted as it stands.
      // (An item that is already an "Unboxed - ..." item moves as itself — sj.destName adds no second prefix.)
      if (g.unboxed && ef.ok && !sj.isUnboxedName(ef.item) && !items.byNorm.has(wsNorm(`Unboxed - ${ef.item}`)) && !sj.unboxedLoose(items.unboxed, `Unboxed - ${ef.item}`)) { e.nameOk = false; e.nameNote = `no "Unboxed - " item for this name in Tally — choose the base item with ✎`; }
      const r = sjInTally(journals, e, g.to_godown || movementRoute(g)?.toGodown);
      e.inTally = r.found; e.refOnly = r.refOnly;
      e._into = g.to_godown || movementRoute(g)?.toGodown;
    }
    sjClaimByRef(batches, journals);
    return { checked: true };
  } catch (err) {
    return { checked: false, why: err.message };
  } finally { sjBusy = false; }
}

// Reading the months behind the last week (1,500+ journals) takes ~6 s of Tally. It used to happen in front of whoever
// opened the Movement screen after the cache lapsed or the app restarted (6.7 s against 0.5 s warm, 2026-10-28), so it is
// done here instead, shortly after start and every 20 min, whenever Tally is free. A busy Tally just waits for the next round.
async function sjWarm() {
  if (tallyBusy()) return;
  sjBusy = true;
  try {
    const { name, error } = await hzPin();   // keep Headphone Zone's journals warm, whatever is in front
    if (!error) await withCompany(name, () => sjTallyIndex({ refreshOld: true }));
  } catch { /* Tally closed or no company open: nothing to keep warm */ } finally { sjBusy = false; }
}
setTimeout(sjWarm, 15e3).unref();
setInterval(sjWarm, 20 * 60e3).unref();

// Where a Movement of Stock group posts: the route RMS sends with it (repaired units and WCID
// replacements included), or — from an RMS that sends none — the fixed Service Godown routes. Null
// when neither knows the condition: nothing is posted for it.
function movementRoute(g) {
  if (g.from_godown && g.to_godown) {
    return { fromGodown: g.from_godown, toGodown: g.to_godown, unboxed: Boolean(g.to_unboxed), fromUnboxed: Boolean(g.from_unboxed) };
  }
  const r = sj.MOVEMENT_ROUTE[g.condition];
  return r ? { fromGodown: sj.MOVEMENT_FROM, toGodown: r.toGodown, unboxed: r.unboxed, fromUnboxed: false } : null;
}

// RMS write-back for a journal posted from a Movement of Stock batch: stamps that condition of the
// batch (or only `movement.movement_ids`), and the RMS cases in it. Same contract as syncToRms — never
// undoes the posting, retryable.
async function syncMovementToRms(journalId, voucherNumber, godown, movement) {
  try {
    const r = await rms.movementRecord(movement.batch_id, movement.condition, voucherNumber, godown, movement.movement_ids);
    store.markSynced(journalId, true);
    return { synced: true, updated: r.updated, cases_updated: r.cases_updated };
  } catch (err) {
    store.markSynced(journalId, false, err.message);
    return { synced: false, error: err.message };
  }
}

// Next RMS-N for a company: one past the highest RMS-N in that company's Stock Journals in Tally.
// The app's own record of what it posted there is used only as a floor, so a number it has issued
// is never handed out again even if that voucher was later deleted in Tally.
async function nextVoucher(company) {
  const taken = await sj.takenNumbers();
  const tallyMax = sj.highestRms(taken);
  const localMax = store.localMaxSeq(company);
  let seq = Math.max(tallyMax, localMax) + 1;
  while (taken.has(`RMS-${seq}`)) seq++;   // belt and braces; cannot normally happen
  return { seq, voucherNumber: `RMS-${seq}`, tallyMax, localMax };
}

// `movement` ({batch_id, condition, movement_ids?}) is set only when the entries come from an RMS
// Movement of Stock batch: the journal remembers it, and the RMS write-back stamps that batch (or
// just those entries). `fromUnboxed` (and an entry's `from_item`) are set only by RMS replacements:
// an unboxed unit, or another product, leaving the From godown.
async function sjCreate(body, { movement = null } = {}) {
  const { entries: raw, fromGodown, toGodown, unboxed, fromUnboxed, narration, expectedCompany, force } = body;
  // "Test — don't update RMS": posts to Tally exactly as usual, but never writes back to production
  // RMS (and never counts towards the duplicate rule). The operator ticks it; there is deliberately
  // no rule based on the company name (the user's decision, 2026-09-29).
  const testMode = body.testMode === true;

  const entries = (Array.isArray(raw) ? raw : [])
    .filter((e) => e && e.reference && e.item)
    .map((e) => {
      // The product leaving: an RMS replacement's own (from_item), unless that is the entry's own product —
      // then it is the item arriving, under the name Tally knows (the movement list may have swapped in the
      // saved Tally item, keeping RMS's name as rms_item).
      const leaving = e.from_item && ![e.item, e.rms_item].includes(e.from_item) ? String(e.from_item) : String(e.item);
      return {
        reference: String(e.reference).trim(), item: String(e.item), fromItem: leaving,
        rma_number: e.rma_number || null, qty: Number(e.qty) || 0,
      };
    });
  if (!entries.length) return [400, { error: 'add at least one reference' }];
  if (!sj.GODOWNS.includes(fromGodown)) return [400, { error: 'invalid From godown' }];
  if (!sj.GODOWNS.includes(toGodown)) return [400, { error: 'invalid To godown' }];
  if (fromGodown === toGodown) return [400, { error: 'From and To godown must differ' }];

  // Duplicate rule — reference + item + from + to. Local, so it answers even with Tally closed.
  // Not applied to test postings: those exist to try things out, and are not counted either.
  if (!force && !testMode) {
    const duplicates = store.findDuplicates(entries, fromGodown, toGodown);
    if (duplicates.length) return [409, { error: 'already posted', duplicates }];
  }

  if (tallyBusy()) return [409, { error: 'Tally is busy with another job — try again in a moment' }];
  sjBusy = true;
  try {
    if (!(await ping())) return [503, { error: 'Tally is not running' }];
    const company = await activeCompany();
    if (!company) return [503, { error: 'Tally is running but no company is open' }];
    // The operator confirmed a company on screen; never post into a different one.
    if (expectedCompany && company !== expectedCompany) {
      return [409, { error: `Tally's open company changed to "${company}". Check it is the right one, then try again.`, company }];
    }

    // Enforced here, not only in the UI: several companies share this Tally, and they do not all
    // have the same godowns. Never leave it to the import to decide what an unknown godown means.
    const godownsInTally = new Set(await listGodowns());
    const missingGodowns = [fromGodown, toGodown].filter((g) => !godownsInTally.has(g));
    if (missingGodowns.length) {
      return [422, { error: `Godown not found in "${company}": ${missingGodowns.join(', ')}` }];
    }

    // Saved item choices (RMS name -> Tally name), then the duplicate rule again for the renamed ones. The item
    // leaving follows the item arriving when they are the same product; a replacement of another product gets
    // its own saved choice.
    const tItems = await sjTallyItems({ inJob: true });
    const renamed = [];
    for (const e of entries) {
      const same = e.fromItem === e.item;
      const ef = sjEffectiveItem(tItems, e.item);
      if (ef.aliased) { e.rms_item = e.item; e.item = ef.item; renamed.push(e); }
      if (same) e.fromItem = e.item;
      else {
        const leaving = sjEffectiveItem(tItems, e.fromItem);
        if (leaving.aliased) e.fromItem = leaving.item;
      }
    }
    if (renamed.length && !force && !testMode) {
      const duplicates = store.findDuplicates(renamed, fromGodown, toGodown);
      if (duplicates.length) return [409, { error: 'already posted', duplicates }];
    }

    const validation = await sj.validateNames(sj.aggregate(entries), Boolean(unboxed), Boolean(fromUnboxed));
    if (validation.unmatched.length) return [422, { error: 'name not matched', unmatched: validation.unmatched }];
    if (validation.noUnit.length) {
      return [422, {
        error: `No unit in Tally for ${validation.noUnit.map((u) => `"${u.item}"`).join(', ')} — Tally would post it with quantity 0. `
          + 'Give the item its unit (Nos) in Tally, then post again.',
        noUnit: validation.noUnit,
      }];
    }
    const lines = validation.lines;

    const { seq, voucherNumber } = await nextVoucher(company);
    const skipped = [];

    const refs = [...new Set(entries.map((e) => e.reference))];
    const narrationText = (narration && String(narration).trim()) || refs.join(', ');
    const voucher = sj.buildVoucher({
      voucherNumber, date: new Date(), fromGodown, toGodown, unboxed: Boolean(unboxed), narration: narrationText, lines,
    });

    const result = await sj.postAndVerify(voucher);
    if (!result.created) return [502, { error: result.error, voucherNumber, skipped }];
    sjIndexCache = null;   // the "In Tally?" list must see this journal at once, not after its 90 s cache

    const totalQty = lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const id = store.insertJournal({
      seq, voucher_number: voucherNumber, voucher_date: todayISO(), company,
      from_godown: fromGodown, to_godown: toGodown, unboxed: Boolean(unboxed),
      narration: narrationText, refs, lines, total_qty: totalQty, test_mode: testMode, movement,
    }, entries);

    sjBusy = false; // Tally work is done; the RMS call below does not touch the gateway.
    // In Tally but not as sent: it is kept in History (the number is used), and RMS is not told —
    // once the voucher is corrected in Tally, History's "Retry RMS update" stamps it.
    if (result.mismatch?.length) {
      store.markSynced(id, false, result.error);
      return [502, { error: result.error, created: true, id, voucherNumber, mismatch: result.mismatch, company, skipped }];
    }
    if (testMode) {
      store.markSynced(id, false, 'test posting — RMS not updated');
      return [200, { created: true, id, voucherNumber, totalQty, company, skipped, rms: { synced: false, test: true } }];
    }
    const sync = movement
      ? await syncMovementToRms(id, voucherNumber, toGodown, movement)
      : await syncToRms(id, voucherNumber, toGodown, entries);
    return [200, { created: true, id, voucherNumber, totalQty, company, skipped, rms: sync }];
  } finally {
    sjBusy = false;
  }
}

async function handleStockJournal(url, req, res) {
  const p = url.pathname.slice('/api/sj'.length);
  const q = (k) => url.searchParams.get(k) || '';

  // Config for the tab: no Tally call, so it is safe to load at any time.
  if (p === '/config') {
    return json(res, 200, { godowns: sj.GODOWNS, rmsConfigured: rms.configured() });
  }

  // The number the next journal will get in the open company. Needs Tally, so it is skipped while
  // a posting holds the gateway; the create itself recomputes it at the moment of posting anyway.
  if (p === '/next') {
    if (tallyBusy()) return json(res, 200, { busy: true, voucherNumber: null });
    try {
      if (!(await ping())) return json(res, 200, { voucherNumber: null, reason: 'Tally is not running' });
      const company = await activeCompany();
      if (!company) return json(res, 200, { voucherNumber: null, reason: 'no company open in Tally' });
      const { voucherNumber, tallyMax, localMax } = await nextVoucher(company);
      return json(res, 200, { voucherNumber, company, tallyMax, localMax });
    } catch (err) {
      return json(res, 200, { voucherNumber: null, reason: err.message });
    }
  }

  // Which of the configured godowns exist in the open company. One Tally call; skipped while busy.
  if (p === '/godowns') {
    if (tallyBusy()) return json(res, 200, { busy: true, godowns: sj.GODOWNS.map((name) => ({ name, existsInTally: null })) });
    try {
      const inTally = new Set(await listGodowns());
      return json(res, 200, { godowns: sj.GODOWNS.map((name) => ({ name, existsInTally: inTally.has(name) })) });
    } catch (err) {
      return json(res, 200, { error: err.message, godowns: sj.GODOWNS.map((name) => ({ name, existsInTally: null })) });
    }
  }

  if (p === '/search') {
    if (!REF_TYPES.includes(q('type'))) return json(res, 400, { error: 'type must be RET, WCID or ORDER_ID' });
    try { return json(res, 200, await rms.search(q('type'), q('q'))); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }

  // Search the open company's stock items (not the "Unboxed - " twins: the picker chooses the base item).
  if (p === '/items') {
    try {
      const items = await sjTallyItems();
      const words = q('q').toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return json(res, 200, { results: [] });
      const results = [...items.names].filter((n) => !/^Unboxed\s*-/i.test(n) && words.every((w) => n.toLowerCase().includes(w))).slice(0, 40);
      return json(res, 200, { results });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }
  // Remember a choice: this RMS name is that Tally item.
  if (p === '/alias' && req.method === 'POST') {
    const { rms_item, tally_item } = await readBody(req);
    if (!rms_item || !tally_item) return json(res, 400, { error: 'rms_item and tally_item are required' });
    try {
      const items = await sjTallyItems();
      if (!items.names.has(tally_item)) return json(res, 400, { error: `"${tally_item}" is not a stock item in the open company` });
      store.setAlias(rms_item, tally_item);
      sjIndexCache = null;
      return json(res, 200, { saved: true });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }

  // RMS says which items the reference covers; the local store says where each was posted before.
  if (p === '/lookup') {
    if (!REF_TYPES.includes(q('type'))) return json(res, 400, { error: 'type must be RET, WCID or ORDER_ID' });
    try {
      const data = await rms.lookup(q('type'), q('ref'));
      data.items = data.items.map((it) => ({ ...it, postedBefore: store.postedBefore(data.reference, it.item) }));
      return json(res, 200, data);
    } catch (err) {
      return json(res, err.status || 502, { error: err.message });
    }
  }

  if (p === '/create' && req.method === 'POST') {
    const [code, body] = await sjCreate(await readBody(req));
    return json(res, code, body);
  }

  // RMS Movement of Stock batches still waiting for a Stock Journal, each condition shown with the
  // godowns it will move between. RMS only, no Tally call, so it loads even while Tally is busy.
  if (p === '/movement-batches') {
    try {
      const { batches } = await rms.movementBatches();
      for (const b of batches) {
        for (const g of b.groups) Object.assign(g, movementRoute(g) || {});
      }
      const tally = await sjAnnotateBatches(batches);
      let company = null;
      try { company = await activeCompany(); } catch { /* Tally down: the screen falls back to the open one */ }   // pinned: the company it was read for
      return json(res, 200, { batches, tally, company });
    } catch (err) {
      return json(res, err.status || 502, { error: err.message });
    }
  }

  // Post one condition of a batch. The entries are re-read from RMS here — never taken from the
  // browser — then go through the normal sjCreate path (godown + name checks, RMS-N, read-back).
  if (p === '/movement-post' && req.method === 'POST') {
    const { batch_id, condition, expectedCompany, testMode, force, movement_ids } = await readBody(req);
    if (!batch_id || !condition) return json(res, 400, { error: 'batch_id and condition are required' });
    let group;
    try {
      const { batches } = await rms.movementBatches();
      group = batches.find((b) => b.batch_id === batch_id)?.groups.find((g) => g.condition === condition);
    } catch (err) {
      return json(res, err.status || 502, { error: err.message });
    }
    if (!group) return json(res, 409, { error: 'This batch is no longer pending in RMS — it may already be posted. Refresh the list.' });
    const route = movementRoute(group);
    if (!route) return json(res, 422, { error: `RMS sent no route for "${condition}" — update RMS, then post again` });
    Object.assign(group, route);   // as on the list: the name checks below read the group's unboxed side
    // Tally is asked afresh: refuse if ANY entry is already in a Stock Journal there (posting the group
    // again would double the stock move, and the RMS stamp would then name the wrong voucher).
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    const probe = [{ groups: [group] }];
    const t = await sjAnnotateBatches(probe, { fresh: true });
    if (!t.checked) return json(res, 409, { error: `Could not check Tally for these entries first: ${t.why}` });
    // Selected cases only: each becomes its OWN journal (narration = its RET, like RMS-2..RMS-18), posted one
    // after the other. RMS stamps that case's Movement of Stock entry (and its RMS case, when the ref is one)
    // with the voucher, so a case that was never logged in RMS is stamped too.
    if (Array.isArray(movement_ids)) {
      const want = new Set(movement_ids.map(String));
      const picked = group.entries.filter((e) => want.has(String(e.movement_id)));
      if (!picked.length || picked.length !== want.size) return json(res, 400, { error: 'select cases that are still pending in this batch' });
      const inT = picked.filter((e) => e.inTally.length);
      if (inT.length) return json(res, 409, { error: 'already in Tally', entries: inT.map((e) => ({ reference: e.reference, item: e.item, inTally: e.inTally })) });
      const results = [];
      for (const e of picked) {
        const [code, body] = await sjCreate({
          entries: [e], fromGodown: route.fromGodown, toGodown: route.toGodown, unboxed: route.unboxed,
          fromUnboxed: route.fromUnboxed,
          narration: sj.caseNarration(e),
          expectedCompany, testMode, force,
        }, { movement: { batch_id, condition, movement_ids: [String(e.movement_id)] } });
        results.push({ reference: e.reference, item: e.item, ok: code === 200, code, ...body });
        // A refusal that belongs to THIS case (name not matched, already posted, the item's own problem) must not
        // hold back the cases below it: carry on. Only a problem every case would meet stops the run — Tally not
        // running, the open company changed, Tally busy, a godown missing.
        const everyCase = code === 503 || Boolean(body.company) || /^Godown not found|busy with another job/.test(String(body.error || ''));
        if (code !== 200 && everyCase) break;
      }
      const created = results.filter((r) => r.ok).length;
      return json(res, created ? 200 : (results[0]?.code || 502), { results, created, failed: results.length - created, notAttempted: picked.length - results.length });
    }
    const dup = group.entries.filter((e) => e.inTally.length);
    if (dup.length) return json(res, 409, { error: 'already in Tally', entries: dup.map((e) => ({ reference: e.reference, item: e.item, inTally: e.inTally })) });
    const refs = [...new Set(group.entries.map((e) => e.reference))];
    const [code, body] = await sjCreate({
      entries: group.entries, fromGodown: route.fromGodown, toGodown: route.toGodown, unboxed: route.unboxed,
      fromUnboxed: route.fromUnboxed,
      narration: `Movement of Stock (${condition}): ${refs.join(', ')}`, expectedCompany, testMode, force,
    }, { movement: { batch_id, condition } });
    return json(res, code, body);
  }

  if (p === '/history') {
    return json(res, 200, { rows: store.listJournals({ q: q('q'), from: q('from'), to: q('to'), limit: q('limit') || 200 }) });
  }

  if (p === '/journal') {
    const j = store.getJournal(Number(q('id')));
    return j ? json(res, 200, j) : json(res, 404, { error: 'journal not found' });
  }

  // How many posted journals still wait for their RMS update (the "Retry RMS update" button).
  if (p === '/unsynced') return json(res, 200, { count: store.unsyncedJournals().length });

  // One button: retry the RMS update of EVERY journal that is not updated yet. Each is tried on its own; a failure
  // does not stop the others, and what is still failing comes back with its reason.
  if (p === '/resync-all' && req.method === 'POST') {
    const todo = store.unsyncedJournals();
    const out = { tried: todo.length, updated: 0, failed: [] };
    for (const j of todo) {
      const r = j.movement ? await syncMovementToRms(j.id, j.voucher_number, j.to_godown, j.movement)
        : await syncToRms(j.id, j.voucher_number, j.to_godown, j.entries);
      if (r.synced) out.updated++; else out.failed.push({ voucher: j.voucher_number, error: r.error });
    }
    return json(res, 200, out);
  }

  // Retry an RMS write-back that failed after a successful Tally posting.
  if (p === '/resync' && req.method === 'POST') {
    const { id } = await readBody(req);
    const j = store.getJournal(Number(id));
    if (!j) return json(res, 404, { error: 'journal not found' });
    if (j.test_mode) return json(res, 409, { synced: false, error: 'test posting — RMS is never updated for it' });
    return json(res, 200, j.movement
      ? await syncMovementToRms(j.id, j.voucher_number, j.to_godown, j.movement)
      : await syncToRms(j.id, j.voucher_number, j.to_godown, j.entries));
  }

  return json(res, 404, { error: 'not found' });
}

// --- Credit Note (Goods Return) ------------------------------------------------------------
// RMS supplies the returns and the Unicommerce detail; lib/creditnote.mjs does the arithmetic (it
// reproduces the old Apps Script to the paisa); Tally is checked before and read back after posting.

const RET_TYPE = 'Credit Note (Return)';
let itemNamesCache = { at: 0, names: null };
// The stock items for matching a credit note's lines: by name, or by an alias (lib/itemmatch.mjs).
async function stockItemNames() {
  if (!itemNamesCache.names || Date.now() - itemNamesCache.at > 10 * 60000) itemNamesCache = { at: Date.now(), names: itemIndex(await listStockItemsWithAliases(), cn.itemKey) };
  return itemNamesCache.names;
}
const ymdOf = (iso) => String(iso || '').slice(0, 10);

// Everything needed to show — or post — one credit note. Never trusts the browser: create() calls this
// again at the moment of posting. Must be called with cnBusy held (it talks to Tally several times).
// The open company and every credit-note number in it. Listing the numbers is the slow part of a check
// (two walks over thousands of vouchers), so a batch check reads it once and shares it.
async function cnTallyContext() {
  if (!(await ping())) throw Object.assign(new Error('Tally is not running'), { status: 503 });
  const company = await activeCompany();
  if (!company) throw Object.assign(new Error('Tally is running but no company is open'), { status: 503 });
  const grNos = new Set(await voucherNumbersOfType(cn.VOUCHER_TYPE));
  const retNos = new Set(await voucherNumbersOfType(RET_TYPE));
  return { company, grNos, retNos, allNos: new Set([...grNos, ...retNos]) };
}

// Existing credit notes (with items) for many orders in one Tally walk per voucher type.
async function cnExistingFor(orderNos, ctx) {
  const numsOf = new Map(orderNos.map((o) => [o, cn.numbersOfOrder(o, ctx.allNos)]));
  const all = [...numsOf.values()].flat();
  const byNo = new Map();
  for (const [type, set] of [[cn.VOUCHER_TYPE, ctx.grNos], [RET_TYPE, ctx.retNos]]) {
    const nums = all.filter((n) => set.has(n));
    for (let i = 0; i < nums.length; i += 200) {
      for (const x of await creditNoteItems(type, nums.slice(i, i + 200))) byNo.set(`${type}|${x.voucherNumber}`, { ...x, type });
    }
  }
  return new Map(orderNos.map((o) => [o, numsOf.get(o).flatMap((n) => [byNo.get(`${cn.VOUCHER_TYPE}|${n}`), byNo.get(`${RET_TYPE}|${n}`)].filter(Boolean))]));
}

// What the order's existing credit notes in Tally already credit: units per SKU, plus any lines whose
// item name matches nothing on the order (still counted, so a renamed item is not credited twice).
function cnCredited(existing, d) {
  const ucItems = d.unicommerce?.items || [];
  return { creditedUnits: cn.creditedUnitsBySku(existing, d.rows, ucItems), unmatched: cn.unmatchedCreditedLines(existing, d.rows, ucItems) };
}

async function cnPrepare(orderNo, rmaNumbers, shared = null) {
  const d = shared?.rms || await rms.cnOrder(orderNo);        // RMS + Unicommerce (not Tally)
  const problems = [], warnings = [];
  const wanted = rmaNumbers?.length ? new Set(rmaNumbers) : null;
  const selected = d.rows.filter((r) => (wanted ? wanted.has(r.rma_number) : !r.credit_note_no));
  for (const r of selected) if (r.credit_note_no) problems.push(`${r.item} (${r.rma_number}) is already on credit note ${r.credit_note_no} in RMS`);
  if (!selected.length) problems.push('nothing to credit — every item of this order already has a credit note in RMS');
  if (d.unicommerce_error) problems.push(`Unicommerce: ${d.unicommerce_error}`);

  const ctx = shared?.ctx || await cnTallyContext();
  const { company } = ctx;
  const taken = new Set([...ctx.allNos, ...cnStore.issuedNumbers(company)]);
  const existing = shared?.existing || (await cnExistingFor([d.order_no], ctx)).get(d.order_no);

  let note = null;
  if (!problems.length) {
    const res = cn.computeCreditNote({ rows: selected, uc: d.unicommerce, ...cnCredited(existing, d) });
    problems.push(...res.problems); warnings.push(...res.warnings);
    note = res.note || null;
  }
  if (note) {
    // Masters must exist exactly; Tally would otherwise reject the voucher or create something new.
    const needLedgers = [...new Set([note.party_ledger, ...note.lines.map((l) => l.ledger), ...note.tax.map((t) => t.ledger), ...(note.cod > 0 ? [cn.COD_LEDGER] : [])])];
    // A batch passes the ledgers it already found in one lookup; only names it has not seen are asked.
    const known = shared?.ledgers;
    const unknown = needLedgers.filter((l) => !known?.has(l));
    const have = new Set([...(known || []), ...(unknown.length ? await existingLedgers(unknown) : [])]);
    for (const l of needLedgers) if (!have.has(l)) problems.push(l === note.party_ledger ? `customer ledger "${l}" not found in Tally` : `ledger "${l}" not found in Tally`);
    // A stock item's own name or one of its aliases; posted under Tally's own name of the item.
    const items = shared?.items || await stockItemNames();
    for (const l of note.lines) resolveLineItem(items, l, problems, warnings);
  }

  const dates = [...new Set(selected.map((r) => r.received_date).filter(Boolean))].sort();
  if (dates.length > 1) warnings.push(`items were received on different days (${dates.join(', ')}); the credit note is dated ${dates.at(-1)}`);
  return {
    order_no: d.order_no, sale_order_code: d.sale_order_code, customer_name: d.customer_name, company,
    rows: d.rows, selected: selected.map((r) => r.rma_number),
    voucher_number: cn.nextCreditNoteNumber(d.order_no, taken), voucher_date: dates.at(-1) || null,
    existing, note, problems, warnings,
  };
}

async function cnSyncToRms(id, voucherNumber, voucherDate, rmaNumbers) {
  try {
    const r = await rms.cnRecord(voucherNumber, voucherDate, rmaNumbers);
    cnStore.markSynced(id, true);
    return { synced: true, updated: r.updated };
  } catch (err) {
    const why = err.data?.already_on_another_credit_note?.length
      ? `RMS already has another credit note for ${err.data.already_on_another_credit_note.map((x) => `${x.rma_number} (${x.credit_note_no})`).join(', ')}`
      : err.message;
    cnStore.markSynced(id, false, why);
    return { synced: false, error: why };
  }
}

// Post one credit note. `inJob` = called by the batch-create job, which already holds the gateway;
// `shared` = that job's Tally context and master lists (RMS data and existing notes are always fresh).
async function cnCreate(body, { inJob = false, shared = null } = {}) {
  const { order_no, rma_numbers, expectedCompany } = body;
  const testMode = body.testMode === true;
  if (!order_no) return [400, { error: 'order_no is required' }];
  if (!inJob && tallyBusy()) return [409, { error: 'Tally is busy with another job — try again in a moment' }];
  cnBusy = true;
  try {
    const p = await cnPrepare(String(order_no), Array.isArray(rma_numbers) ? rma_numbers.map(String) : null,
      shared ? { ctx: shared.ctx, ledgers: shared.ledgers, items: shared.items } : null);
    if (expectedCompany && p.company !== expectedCompany) return [409, { error: `Tally's open company changed to "${p.company}". Check it is the right one, then try again.` }];
    if (p.problems.length || !p.note) return [422, { error: 'cannot post', problems: p.problems, warnings: p.warnings }];
    if (!p.voucher_date) return [422, { error: 'no received date in RMS for these items' }];
    // Re-read the open company right before writing: a batch runs for minutes and the operator can
    // switch companies in Tally meanwhile. Nothing is posted into a company other than the expected one.
    const nowCompany = await activeCompany();
    if (nowCompany !== p.company || (expectedCompany && nowCompany !== expectedCompany)) {
      return [409, { error: `Tally's open company changed to "${nowCompany || 'none'}". Check it is the right one, then try again.` }];
    }

    const voucher = cn.buildCreditNoteVoucher({ voucherNumber: p.voucher_number, date: p.voucher_date, orderNo: p.order_no, note: p.note });
    let response;
    try { response = await importVouchers([voucher]); }
    catch (err) { return [502, { error: `Tally import failed: ${err.message}` }]; }

    // The read-back is the proof; a clean import response is not.
    const back = await readCreditNote(cn.VOUCHER_TYPE, p.voucher_number, p.voucher_date.replace(/-/g, ''));
    if (!back || back.duplicates) {
      const errs = response?.error_list?.join('; ') || (response?.data?.import_result ? JSON.stringify(response.data.import_result) : '');
      return [502, { error: back?.duplicates ? `${back.duplicates} vouchers numbered ${p.voucher_number} on that date — check Tally` : `the credit note is not in Tally after import${errs ? `: ${errs}` : ''}` }];
    }
    const partyLine = back.ledgers.find((l) => l.ledger === p.note.party_ledger);
    const checks = [];
    if (back.party !== p.note.party_ledger) checks.push(`party is "${back.party}"`);
    if (!partyLine || Math.abs(Math.abs(partyLine.amount) - p.note.party_amount) > 0.01) checks.push(`party amount is ${partyLine ? Math.abs(partyLine.amount) : 'missing'}, expected ${p.note.party_amount}`);
    if (back.items.length !== p.note.lines.length) checks.push(`${back.items.length} item line(s), expected ${p.note.lines.length}`);
    if (back.countryOfResidence !== 'India' || back.consigneeCountry !== 'India') checks.push('country is not India on both fields');
    const warnings = [...p.warnings];
    if (back.natureOfReturn !== cn.REASON) warnings.push(`reason for issuing note reads "${back.natureOfReturn || 'empty'}" in Tally`);
    if (/error/i.test(back.statusBeforeCreate)) warnings.push('Tally marked this voucher "Error" when it was created — open it in Tally and check');

    const id = cnStore.insertCreditNote({
      voucher_number: p.voucher_number, voucher_date: p.voucher_date, company: p.company, order_no: p.order_no,
      party: p.note.party_ledger, invoice_no: p.note.invoice_no, amount: p.note.party_amount,
      note: { ...p.note, warnings, checks }, rma_numbers: p.selected, test_mode: testMode,
    });
    cnBusy = false;   // Tally work is done; the RMS call below does not touch the gateway
    if (checks.length) {
      cnStore.markSynced(id, false, `posted, but the read-back differs: ${checks.join('; ')}`);
      return [200, { created: true, id, voucherNumber: p.voucher_number, company: p.company, checks, warnings, rms: { synced: false, error: 'not sent: the read-back differs — check the credit note in Tally first' } }];
    }
    if (testMode) {
      cnStore.markSynced(id, false, 'test posting — RMS not updated');
      return [200, { created: true, id, voucherNumber: p.voucher_number, company: p.company, warnings, amount: p.note.party_amount, rms: { synced: false, test: true } }];
    }
    const sync = await cnSyncToRms(id, p.voucher_number, p.voucher_date, p.selected);
    return [200, { created: true, id, voucherNumber: p.voucher_number, company: p.company, warnings, amount: p.note.party_amount, rms: sync }];
  } catch (err) {
    return [err.status || 500, { error: err.message }];
  } finally {
    cnBusy = false;
  }
}

// --- Batch build and batch create (the Material Out pattern) ------------------------------------
// Fetch = one server job that prepares EVERY order of the date range: RMS + Unicommerce, then Tally
// (numbers, existing credit notes, ledgers, stock items) read once for the whole batch. The screen then
// shows the finished report and nothing loads while ticking. Create = one server job that posts the
// ticked orders one at a time; each is re-checked against Tally (fresh RMS data, existing notes,
// numbers no older than a minute, and the open company) just before it is written.





const cnAlreadyCredited = (problems) => problems.length > 0 && problems.every((x) => /already credited/.test(x));
const cnStatusOf = (p) => (p.error ? 'error' : !p.problems.length && p.note ? 'ready' : p.existing?.length && cnAlreadyCredited(p.problems) ? 'intally' : 'blocked');
function cnCount(rows) {
  const counts = { all: rows.length, ready: 0, intally: 0, blocked: 0, error: 0, done: 0, failed: 0 };
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  const readyAmount = rows.filter((r) => r.status === 'ready').reduce((s, r) => s + (r.note?.party_amount || 0), 0);
  return { counts, totals: { readyAmount: Math.round(readyAmount * 100) / 100 } };
}

async function cnBuild(from, to) {
  const t0 = Date.now();
  S.cnJob = { type: 'build', running: true, done: 0, total: 0, message: 'Reading Good Returns without a credit note from RMS…', error: '' };
  try {
    const pend = await rms.cnPending(from, to);
    const orders = pend.orders.filter((o) => o.order_no);
    S.cnJob.total = orders.length;
    S.cnJob.message = 'Fetching each order from RMS and Unicommerce…';

    // RMS / Unicommerce, a few at a time — these calls never touch Tally.
    const rmsData = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < orders.length) {
        const o = orders[next++];
        try { rmsData.set(o.order_no, await rms.cnOrder(o.order_no)); } catch (err) { rmsData.set(o.order_no, err); }
        S.cnJob.done++;
      }
    }));

    // Tally, once for the whole batch, one request at a time.
    S.cnJob.message = 'Checking every order against Tally (numbers, existing credit notes, ledgers, items)…';
    cnBusy = true;
    let ctx, rows = [];
    try {
      ctx = await cnTallyContext();
      const okOrders = orders.filter((o) => !(rmsData.get(o.order_no) instanceof Error)).map((o) => rmsData.get(o.order_no));
      const existing = await cnExistingFor(okOrders.map((d) => d.order_no), ctx);
      itemNamesCache = { at: 0, names: null };                 // fresh item list for a new build
      const items = await stockItemNames();
      // Every ledger any of these credit notes would use, found in a few lookups instead of one per order.
      const want = new Set([cn.COD_LEDGER]);
      for (const d of okOrders) {
        const r = cn.computeCreditNote({ rows: d.rows.filter((x) => !x.credit_note_no), uc: d.unicommerce, ...cnCredited(existing.get(d.order_no) || [], d) });
        if (r.note) for (const l of [r.note.party_ledger, ...r.note.lines.map((x) => x.ledger), ...r.note.tax.map((x) => x.ledger)]) want.add(l);
      }
      const names = [...want].filter(Boolean), ledgers = new Set();
      for (let i = 0; i < names.length; i += 150) for (const n of await existingLedgers(names.slice(i, i + 150))) ledgers.add(n);
      S.cnMasters = { ledgers, items };

      for (const o of orders) {
        const d = rmsData.get(o.order_no);
        let p;
        if (d instanceof Error) p = { order_no: o.order_no, error: `RMS: ${d.message}`, problems: [], warnings: [] };
        else {
          try { p = await cnPrepare(o.order_no, null, { rms: d, ctx, existing: existing.get(d.order_no) || [], ledgers, items }); }
          catch (err) { p = { order_no: o.order_no, error: err.message, problems: [], warnings: [] }; }
        }
        rows.push({
          ...p, status: cnStatusOf(p),
          customer_name: o.customer_name, customer_email: o.customer_email, invoice_no: o.invoice_no,
          first_received_date: o.first_received_date, rms_items: o.items,
        });
      }
    } finally { cnBusy = false; }

    S.cnReport = { builtAt: new Date().toISOString(), from, to, company: ctx.company, rows, truncated: Boolean(pend.truncated), ...cnCount(rows) };
    const c = S.cnReport.counts;
    S.cnJob = { type: 'build', running: false, error: '',
      message: `Built in ${Math.round((Date.now() - t0) / 1000)} s — ${c.ready} ready, ${c.intally} already in Tally, ${c.blocked + c.error} blocked${pend.truncated ? ' (more than 3,000 returns: narrow the dates)' : ''}.` };
  } catch (err) {
    cnBusy = false;
    S.cnJob = { type: 'build', running: false, message: '', error: err.message };
  }
}

async function cnCreateBatch(orderNos, testMode) {
  const company = S.cnReport.company;
  const byOrder = new Map(S.cnReport.rows.map((r) => [r.order_no, r]));
  const list = orderNos.map((o) => byOrder.get(o)).filter((r) => r && r.status === 'ready');
  S.cnStopAsked = false;
  S.cnJob = { type: 'create', running: true, done: 0, total: list.length, message: 'Posting credit notes…', error: '' };
  const result = { created: 0, failed: 0, skipped: 0, rmsMissed: 0, stopped: false, company, testMode };
  let shared = null, sharedAt = 0;
  try {
    // Masters found by the build (a ledger it did not see is still looked up); the numbers are re-read
    // whenever they are more than a minute old.
    shared = { ledgers: S.cnMasters?.ledgers || new Set(), items: S.cnMasters?.items || null };
    if (!shared.items) { cnBusy = true; try { shared.items = await stockItemNames(); } finally { cnBusy = false; } }
    for (const row of list) {
      if (S.cnStopAsked) { result.stopped = true; break; }
      if (!shared.ctx || Date.now() - sharedAt > 60000) {
        cnBusy = true;
        try { shared.ctx = await cnTallyContext(); sharedAt = Date.now(); } finally { cnBusy = false; }
      }
      S.cnJob.message = `Posting ${S.cnJob.done + 1} of ${list.length}: order ${row.order_no}…`;
      row.status = 'posting';
      const [code, res] = await cnCreate({ order_no: row.order_no, rma_numbers: row.selected, expectedCompany: company, testMode }, { inJob: true, shared });
      if (code === 200 && res.created) {
        result.created++;
        shared.ctx.grNos.add(res.voucherNumber); shared.ctx.allNos.add(res.voucherNumber);
        const rmsOk = Boolean(res.rms?.synced || res.rms?.test) && !res.checks?.length;
        if (!rmsOk) result.rmsMissed++;
        Object.assign(row, { status: 'done', created: { voucherNumber: res.voucherNumber, id: res.id, rmsOk,
          rmsText: res.checks?.length ? `read-back differs: ${res.checks.join('; ')} — check in Tally; RMS not updated`
            : res.rms?.test ? 'test — RMS not updated' : res.rms?.synced ? 'RMS updated' : `RMS NOT updated: ${res.rms?.error} — retry from History` } });
      } else if (cnAlreadyCredited(res.problems || [])) {
        result.skipped++;
        Object.assign(row, { status: 'intally', problems: res.problems });   // credited elsewhere since Fetch: nothing written
      } else {
        result.failed++;
        Object.assign(row, { status: 'failed', failure: res.problems?.length ? res.problems.join(' · ') : (res.error || 'post failed') });
        if (/company changed/i.test(res.error || '')) { result.stopped = true; result.companyChanged = res.error; break; }
      }
      S.cnJob.done++;
    }
  } catch (err) {
    S.cnJob.error = err.message;
  } finally {
    for (const r of S.cnReport.rows) if (r.status === 'posting') r.status = 'ready';
    Object.assign(S.cnReport, cnCount(S.cnReport.rows));
    const left = list.filter((r) => r.status === 'ready').length;
    S.cnJob = { type: 'create', running: false, done: S.cnJob.done, total: list.length, error: S.cnJob.error || result.companyChanged || '', result,
      message: `Created ${result.created} credit note(s) in ${company}${testMode ? ' (TEST — RMS not updated)' : ''}.`
        + (result.failed ? ` ${result.failed} not posted.` : '') + (result.skipped ? ` ${result.skipped} already credited elsewhere.` : '')
        + (result.rmsMissed && !testMode ? ` RMS not updated for ${result.rmsMissed} — retry from History.` : '') + (left ? ` ${left} not attempted (stopped).` : '') };
  }
}

async function handleCreditNote(url, req, res) {
  const p = url.pathname.slice('/api/cn'.length);
  const q = (k) => url.searchParams.get(k) || '';

  // Fetch: build the whole report in the background; the screen follows it through /api/state.
  if (p === '/build' && req.method === 'POST') {
    const { from, to } = await readBody(req);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) return json(res, 400, { error: 'pick a received-date range (from ≤ to)' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    cnBuild(from, to);
    return json(res, 202, { started: true });
  }
  // The finished report: every order with its credit note, problems and status (read once by the screen).
  if (p === '/rows') return json(res, 200, S.cnReport ? { ...S.cnReport } : { rows: [] });
  // The same report as an Excel workbook (from memory; Tally is not asked anything).
  if (p === '/excel') {
    if (!S.cnReport) return json(res, 409, { error: 'press Fetch first' });
    const sp = url.searchParams, view = sp.has('f') || sp.has('q') ? cnView(S.cnReport.rows, { filter: sp.get('f') || '', q: sp.get('q') || '' }) : null;
    const buffer = await creditNoteReportToXlsx(view ? { ...S.cnReport, rows: view.rows, viewNote: view.note } : S.cnReport);
    const range = S.cnReport.from === S.cnReport.to ? S.cnReport.from : `${S.cnReport.from}-to-${S.cnReport.to}`;
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="credit-notes-${range}.xlsx"`,
    });
    return res.end(Buffer.from(buffer));
  }
  // Create the ticked orders (one at a time, each re-checked) in the background.
  if (p === '/create-batch' && req.method === 'POST') {
    const { orders, testMode } = await readBody(req);
    if (!S.cnReport) return json(res, 409, { error: 'press Fetch first' });
    if (!Array.isArray(orders) || !orders.length) return json(res, 400, { error: 'tick at least one ready order' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    cnBusy = true;
    let company;
    try { company = await activeCompany(); } finally { cnBusy = false; }
    if (company !== S.cnReport.company) return json(res, 409, { error: `This list is for "${S.cnReport.company}" but Tally has "${company || 'no company'}" in front. Bring "${S.cnReport.company}" to the front in Tally, then post.` });
    cnCreateBatch(orders.map(String), testMode === true);
    return json(res, 202, { started: true });
  }
  if (p === '/stop' && req.method === 'POST') { S.cnStopAsked = true; return json(res, 200, { stopping: true }); }

  if (p === '/pending') {   // RMS only — safe while Tally is busy
    try { return json(res, 200, await rms.cnPending(q('from'), q('to'))); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }
  if (p === '/preview') {
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    cnBusy = true;
    try {
      const rmas = q('rmas') ? q('rmas').split(',').filter(Boolean) : null;
      return json(res, 200, await cnPrepare(q('order'), rmas));
    } catch (err) {
      return json(res, err.status || 502, { error: err.message });
    } finally { cnBusy = false; }
  }
  if (p === '/create' && req.method === 'POST') {
    const [code, body] = await cnCreate(await readBody(req));
    return json(res, code, body);
  }
  if (p === '/history') return json(res, 200, { rows: cnStore.listCreditNotes({ q: q('q'), from: q('from'), to: q('to'), limit: q('limit') || 200 }) });
  if (p === '/note') {
    const n = cnStore.getCreditNote(Number(q('id')));
    return n ? json(res, 200, n) : json(res, 404, { error: 'credit note not found' });
  }
  if (p === '/resync' && req.method === 'POST') {
    const { id } = await readBody(req);
    const n = cnStore.getCreditNote(Number(id));
    if (!n) return json(res, 404, { error: 'credit note not found' });
    if (n.test_mode) return json(res, 409, { synced: false, error: 'test posting — RMS is never updated for it' });
    if (n.note?.checks?.length) return json(res, 409, { synced: false, error: 'the read-back differed — check the credit note in Tally before updating RMS' });
    return json(res, 200, await cnSyncToRms(n.id, n.voucher_number, n.voucher_date, n.rma_numbers));
  }
  return json(res, 404, { error: 'not found' });
}

// --- Unicommerce Sales -----------------------------------------------------------------------
// Unicommerce's "Tally GST Report 3.0" export supplies the sales; lib/ucsales.mjs does the accounting
// (verified field-for-field against 518 real, already-posted Oct-10 Sales vouchers); Tally is checked
// before and read back after posting, same discipline as Credit Note.
//
// One difference from Credit Note: the party (customer email) ledger is allowed to not exist yet — a
// new customer is normal here, not an error — so it is created on the spot (lib/tally.mjs
// importMasters, NOT yet proven the way voucher import is; the read-back after posting is what proves
// it worked, every time, not just the first time).

// Normalizes both whitespace runs AND spacing around hyphens, so "Klipsch - The Fives" (Unicommerce)
// and "Klipsch-The Fives" (Tally) compare equal — confirmed as the same product, 2026-10-15.
// Inch / quote marks too: Unicommerce sends 64” (U+201D) where Tally's own name reads 64? (Tally exports the mark it cannot hold as a
// literal "?"), and other items have a straight " — all of them are the same mark (2026-11-14, Dekoni CBZ-HP-64-TW-4.4).
const itemKey = (name) => String(name || '').replace(/[?“”″ʺ"]/g, '"').replace(/[‘’′']/g, "'")
  .replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();

// Cheap: ping + which company is open. Does NOT touch voucher data — safe to call on every loop
// iteration of a batch, unlike the duplicate-number check below.
async function ucTallyContext(needIso = gst.istToday()) {   // needIso: how far the company period must reach (null: not checked here)
  if (!(await ping())) throw Object.assign(new Error('Tally is not running'), { status: 503 });
  const company = await activeCompany();
  if (!company) throw Object.assign(new Error('Tally is running but no company is open'), { status: 503 });
  if (needIso) await periodGuard(needIso);
  return { company };
}

// Tally hides every voucher outside the open company's CURRENT PERIOD (Alt+F2) from every request. If the
// period stops short, a duplicate check sees nothing and treats posted documents as missing — on
// 2026-10-22 Tally was reopened with the period ending 30-Sep and the COD check took 309 posted AWBs for
// unposted. So any job that needs dates up to `needIso` is refused until the period reaches it.
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymdText = (y) => `${+y.slice(6, 8)}-${MON3[+y.slice(4, 6) - 1]}-${y.slice(0, 4)}`;
async function periodGuard(needIso) {
  const need = String(needIso).replace(/-/g, '');
  const p = await companyPeriod();
  if (p?.to && p.to < need) {
    // p.to is the real period end (see companyPeriod): Tally's current date (F2) hides nothing.
    throw Object.assign(new Error(`Tally's current period ends ${ymdText(p.to)}, so Tally hides every entry after that date. `
      + `In Tally press Alt+F2 (Change Period — F2 only changes the date), set it to 1-4-${p.from ? p.from.slice(0, 4) : '2026'} to 31-3-${p.from ? +p.from.slice(0, 4) + 1 : '2027'}, then try again. `
      + `(Tally reported: period end ${p.endingAt ? ymdText(p.endingAt) : '—'}, to-date ${p.svTo ? ymdText(p.svTo) : 'not given'}, its own date ${p.currentDate ? ymdText(p.currentDate) : '—'}.)`), { status: 409 });
  }
}

const ymd8 = (yyyy_mm_dd) => String(yyyy_mm_dd).replace(/-/g, '');

// Invoice numbers already in Tally, for duplicate detection: number -> { cancelled, type, date }.
// Deliberately scoped by typed date range — Sales holds far more volume than Credit Note, and the
// unscoped all-time walk timed out Tally when this was tried. Three things it guards against:
//   - a voucher CANCELLED in Tally keeps its number and is listed here (flag cancelled), so a
//     cancelled invoice is never imported again (verified 15-16 Oct 2026: 7 of 7 cancelled found);
//   - every Sales-class type is read (Sales, UniCommerce Sales…), not just the one this tab posts;
//   - the window is widened by TAKEN_MARGIN_DAYS each side, so an invoice Tally dated a day or two
//     off from Unicommerce is still seen as taken, not posted a second time.
const TAKEN_MARGIN_DAYS = 3;
async function ucTakenNumbers(company, from, to) {
  const shift = (iso, days) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const taken = new Map();
  for (const v of await salesNumbersInRange(ymd8(shift(from, -TAKEN_MARGIN_DAYS)), ymd8(shift(to, TAKEN_MARGIN_DAYS)))) {
    // A number on two vouchers (cancelled + re-entered) counts as live if any copy is live.
    const prev = taken.get(v.no);
    taken.set(v.no, { cancelled: v.cancelled && (!prev || prev.cancelled), type: v.type, date: v.date, ref: (!v.cancelled && v.ref) || prev?.ref || v.ref });
  }
  for (const n of ucStore.issuedNumbers(company)) if (!taken.has(n)) taken.set(n, { cancelled: false, type: 'posted from this app', date: null });
  return taken;
}

// Invoices already in Tally under a date AFTER the report's period. A sale posted with "Post on date" (today's date, or any other)
// is dated there, not on its order date, so the period scan above never sees it — and the other PC, whose own record of what it
// posted is empty, offered it again as "ready" (2026-11-05: 70 old Apr–Jun orders posted on 20-30 Oct and 4 Nov looked unposted on
// a second PC; Tally refused them, "not found in Tally after import"). So everything from just past the period up to today is
// scanned too (a month at a time) and its numbers count as taken. Kept 5 min; skipped when the period already reaches today.
// Both sides of the period are scanned: from the start of the financial year up to the period, and from the period up to today.
let ucLaterCache = null;
async function ucTakenLater(company, fromIso, toIso) {
  const shift = (iso, days) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const today = gst.istToday();
  const fy = `${+fromIso.slice(5, 7) >= 4 ? fromIso.slice(0, 4) : +fromIso.slice(0, 4) - 1}-04-01`;
  const windows = [[fy, shift(fromIso, -(TAKEN_MARGIN_DAYS + 1))], [shift(toIso, TAKEN_MARGIN_DAYS + 1), today]].filter(([a, b]) => a <= b);
  if (!windows.length) return new Map();
  const key = `${company}|${fy}|${fromIso}|${toIso}|${today}`;
  if (ucLaterCache && ucLaterCache.key === key && Date.now() - ucLaterCache.at < 300e3) return ucLaterCache.map;
  const map = new Map();
  for (const [wFrom, wTo] of windows) {
    for (let from = wFrom; from <= wTo;) {
      const d = new Date(`${from}T00:00:00Z`);
      const monthEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      const to = monthEnd < wTo ? monthEnd : wTo;
      for (const v of await salesNumbersInRange(ymd8(from), ymd8(to))) {
        const prev = map.get(v.no);
        map.set(v.no, { cancelled: v.cancelled && (!prev || prev.cancelled), type: v.type, date: v.date, ref: (!v.cancelled && v.ref) || prev?.ref || v.ref });
      }
      from = shift(to, 1);
    }
  }
  ucLaterCache = { key, at: Date.now(), map };
  return map;
}

// Checks one order against Tally masters (sales/tax/charge ledgers and stock items must already exist;
// the party ledger does not — see module note above). `known` lets a batch share lookups it already did.
async function ucCheckMasters(note, known) {
  const problems = [], warnings = [];
  const namesOf = () => [...new Set([...note.lines.map((l) => l.ledger), ...note.tax.map((t) => t.ledger), ...note.charges.map((c) => c.ledger)])];
  const haveLedgers = known?.ledgers || new Set();
  // A ledger Tally knows under its older spelling (5% GST) is posted under that one, not blocked.
  const renamed = ucsales.aliasLedgers(note, haveLedgers);
  const unknownLedgers = namesOf().filter((l) => !haveLedgers.has(l));
  const foundLedgers = new Set([...haveLedgers, ...(unknownLedgers.length
    ? await existingLedgers([...unknownLedgers, ...unknownLedgers.flatMap((l) => ucsales.aliasesOf(l))]) : [])]);
  renamed.push(...ucsales.aliasLedgers(note, foundLedgers));
  for (const l of namesOf()) if (!foundLedgers.has(l)) problems.push(`ledger "${l}" not found in Tally`);

  // Deliberately NOT falling back to "Unboxed - <name>" when the bare name has no match: whether a
  // unit is unboxed is a fact about what was actually sold (it shows up in Unicommerce's own Product
  // Name when it applies, e.g. "Unboxed - FiiO - JT1 - Black..."), not something to infer from what
  // Tally happens to have in stock. Substituting it silently would post against the wrong physical
  // inventory. A name with no match — boxed or unboxed — stays blocked (2026-10-15 correction).
  // A stock item's own name or one of its aliases (2026-12-12); posted under Tally's own name of the item.
  const items = known?.items || itemIndex(await listStockItemsWithAliases(), itemKey);
  for (const l of note.lines) resolveLineItem(items, l, problems, warnings);
  return { problems, warnings, ledgers: foundLedgers, items, renamed };
}

async function ucPrepare(order, { ctx, taken, known } = {}) {
  const computed = ucsales.computeSalesOrder(order);
  const problems = [...computed.problems], warnings = [...computed.warnings];
  const context = ctx || await ucTallyContext();
  const alreadyPosted = taken.has(order.invoice);
  let masters = null;
  if (computed.ok && !alreadyPosted) {
    masters = await ucCheckMasters(computed.note, known);
    problems.push(...masters.problems);
    warnings.push(...masters.warnings);
    for (const [from, to] of masters.renamed) warnings.push(`ledger "${from}" is "${to}" in Tally — posted to that`);
  }
  return {
    invoice: order.invoice, sale_order_number: computed.note?.sale_order_number || order.saleOrderNumber,
    customer_name: order.customerName, customer_email: order.customerEmail, date: order.date,
    payment_method: order.paymentMethod, rows: order.rows,
    company: context.company, already_posted: alreadyPosted,
    tally_cancelled: alreadyPosted ? Boolean(taken.get(order.invoice)?.cancelled) : false,
    note: computed.ok ? computed.note : null, problems, warnings,
    masters: masters ? { ledgers: masters.ledgers, items: masters.items } : null,
  };
}

const ucStatusOf = (p) => (p.error ? 'error' : p.already_posted ? 'intally' : !p.problems.length && p.note ? 'ready' : 'blocked');
// A sale that belongs to the OTHER office (Mumbai orders while Chennai's company is open, and the reverse) is status 'other':
// not in "All orders", never posted here, counted on its own card.
const ucOtherRow = (o, company, office, computed) => ({
  invoice: o.invoice, sale_order_number: computed.note?.sale_order_number || o.saleOrderNumber, customer_name: o.customerName,
  customer_email: o.customerEmail, date: o.date, payment_method: o.paymentMethod, rows: o.rows, company, already_posted: false,
  tally_cancelled: false, note: computed.ok ? computed.note : null, problems: [], warnings: [], masters: null, status: 'other', office,
});
function ucCount(rows) {
  const counts = { all: rows.filter((r) => r.status !== 'other').length, other: 0, ready: 0, intally: 0, cancelled: 0, blocked: 0, error: 0, done: 0, failed: 0 };
  // An invoice cancelled in Tally keeps its number and is never imported again; it has its own count, so the
  // ones whose sale Unicommerce still shows (a delivered, paid order with no live invoice) can be seen.
  for (const r of rows) {
    const k = r.status === 'intally' && r.tally_cancelled ? 'cancelled' : r.status;
    counts[k] = (counts[k] || 0) + 1;
  }
  const readyAmount = rows.filter((r) => r.status === 'ready').reduce((s, r) => s + (r.note?.party_amount || 0), 0);
  return { counts, totals: { readyAmount: Math.round(readyAmount * 100) / 100 } };
}






async function ucBuild(from, to) {
  const t0 = Date.now();
  S.ucJob = { type: 'build', running: true, done: 0, total: 0, message: 'Pulling the Unicommerce sales report…', error: '' };
  try {
    // Asked up to today, then cut back to the days picked: an invoice Unicommerce changed later is only in a report reaching that day.
    const ask = ucsales.reportWindow(from, to, gst.istToday());
    if (ask.to !== to) S.ucJob.message = `Pulling the Unicommerce sales report (${from} to ${ask.to}, so invoices Unicommerce changed later are included)…`;
    const report = await uc.fetchSalesReport(ask.from, ask.to);
    const orders = ask.to === to ? report.orders : ucsales.ordersInDays(report.orders, from, to);
    const rowCount = ask.to === to ? report.rowCount : orders.reduce((n, o) => n + (o.rows?.length || 0), 0);
    S.ucJob.total = orders.length;
    S.ucJob.message = `Checking ${orders.length} order(s) against Tally (numbers, ledgers, items)…`;
    ucBusy = true;
    let ctx, rows = [], office = 'chennai';
    try {
      ctx = await ucTallyContext();
      const taken = await ucTakenNumbers(ctx.company, from, to);
      const items = itemIndex(await listStockItemsWithAliases(), itemKey);   // stock items by name or alias
      // Which office the open company is: its own sales are prepared; the other office's are only counted (status 'other').
      office = ucsales.officeOfCompany(ctx.company);
      const want = new Set();
      for (const o of orders) {
        if (ucsales.orderOffice(o) === (office === 'mumbai' ? 'chennai' : 'mumbai')) continue;   // the other office's: no master checks
        const c = ucsales.computeSalesOrder(o);
        if (c.ok) for (const l of [...c.note.lines.map((x) => x.ledger), ...c.note.tax.map((x) => x.ledger), ...c.note.charges.map((x) => x.ledger)]) {
          want.add(l);
          for (const a of ucsales.aliasesOf(l)) want.add(a);
        }
      }
      const names = [...want], ledgers = new Set();
      for (let i = 0; i < names.length; i += 150) for (const n of await existingLedgers(names.slice(i, i + 150))) ledgers.add(n);
      S.ucMasters = { ledgers, items };
      for (const o of orders) {
        const off = ucsales.orderOffice(o);
        if (off !== 'mixed' && off !== office) { rows.push(ucOtherRow(o, ctx.company, off, ucsales.computeSalesOrder(o))); S.ucJob.done++; continue; }
        const p = await ucPrepare(o, { ctx, taken, known: S.ucMasters });
        if (off === 'mixed') p.problems.push('this invoice has lines for both the Chennai (warehouse) and the Mumbai (HZM) billing party code — it cannot be booked in either company until that is sorted out in Unicommerce');
        rows.push({ ...p, status: ucStatusOf(p) });
        S.ucJob.done++;
      }
      // Orders that look unposted (ready / blocked) may already be in Tally under a later date: look there too.
      const open = rows.filter((r) => r.status === 'ready' || r.status === 'blocked');
      if (open.length) {
        S.ucJob.message = `Checking ${open.length} order(s) against vouchers Tally holds under other dates (whole year to today)…`;
        const later = await ucTakenLater(ctx.company, from, to);
        for (const r of open) {
          const t = later.get(r.invoice);
          if (!t) continue;
          r.already_posted = true; r.tally_cancelled = t.cancelled; r.problems = [];
          r.warnings = [...(r.warnings || []), `voucher ${r.invoice} already exists in Tally, dated ${ymdText(t.date)} (not on its order date)`];
          r.status = 'intally';
        }
        // Order-number check: the ORDER already on a live Sales invoice in Tally (any date this year, any number), or twice in this list.
        const byOrder = ucsales.invoicesByOrder(taken, later);
        const stillOpen = open.filter((r) => r.status !== 'intally');
        const sameList = new Map();
        for (const r of stillOpen) { const k = ucsales.orderKey(r.sale_order_number); if (k) sameList.set(k, [...(sameList.get(k) || []), r.invoice]); }
        for (const r of stillOpen) {
          const p = ucsales.orderAlreadyInvoiced(r.invoice, r.sale_order_number, byOrder) || ucsales.orderTwiceInList(r.invoice, r.sale_order_number, sameList);
          if (p) { r.problems = [...(r.problems || []), p]; r.status = 'blocked'; }
        }
      }
    } finally { ucBusy = false; }
    S.ucReport = { builtAt: new Date().toISOString(), from, to, company: ctx.company, office, rowCount, rows, ...ucCount(rows) };
    const c = S.ucReport.counts;
    S.ucJob = { type: 'build', running: false, error: '',
      message: `Built in ${Math.round((Date.now() - t0) / 1000)} s — ${rowCount} line(s) across ${c.all} order(s): ${c.ready} ready, ${c.intally} already in Tally, ${c.blocked} blocked`
        + `${c.other ? `; ${c.other} belong to the ${office === 'mumbai' ? 'Chennai' : 'Mumbai'} office (not here)` : ''}.` };
  } catch (err) {
    ucBusy = false;
    S.ucJob = { type: 'build', running: false, message: '', error: err.message };
  }
}

// order.date ("DD-MM-YYYY") -> Tally's YYYYMMDD.
function ucTallyDate(ddmmyyyy) {
  const dm = String(ddmmyyyy || '').match(/^(\d{2})-(\d{2})-(\d{4})$/);
  return dm ? `${dm[3]}${dm[2]}${dm[1]}` : null;
}

// Batch size for both the import call and the read-back call. Conservative: each voucher's JSON can
// run a few KB with several items, and this has not yet been measured at scale against this gateway
// the way the read-only recipes in the TDL skill's new reference doc have been. Tune after a real run.
const UC_BATCH_SIZE = 40;
// How often (ms) to re-confirm the open company hasn't changed mid-run. A full check, not per voucher.
const UC_COMPANY_CHECK_INTERVAL = 15000;
// Tally hangs when a thousand sales arrive back to back (reported 2026-11-04: it stalls around 670-780 vouchers). So the run is
// gentle on it: a short pause after every batch, a longer rest after every UC_REST_EVERY vouchers, and — the important part —
// the run STOPS the moment Tally fails to answer a batch, instead of queuing the next batches into a Tally that is already stuck.
// All three can be tuned in .env (UC_BATCH_PAUSE_MS, UC_REST_EVERY, UC_REST_MS); a click on Stop works during the rests.
const UC_BATCH_PAUSE_MS = Number(process.env.UC_BATCH_PAUSE_MS ?? 1500);
const UC_REST_EVERY = Number(process.env.UC_REST_EVERY ?? 200);
const UC_REST_MS = Number(process.env.UC_REST_MS ?? 15000);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits `ms`, in one-second slices so Stop is honoured; keeps the job message informative while resting.
async function ucRest(ms, message) {
  const until = Date.now() + ms;
  while (Date.now() < until && !S.ucStopAsked) {
    S.ucJob.message = `${message} (${Math.ceil((until - Date.now()) / 1000)} s)`;
    await sleepMs(Math.min(1000, until - Date.now()));
  }
}

// Every Sales import reply is kept, so a refusal can be read later (like data/cod-import.log and purchase-import.log).
// The voucher numbers Tally names as the reason a batch import was refused (reply.error_list[].data.import_result.vchnumber).
// Tally refuses the WHOLE batch for one bad voucher (created 0), so these are the culprits and everything else in the batch is innocent.
const ucCulprits = ucsales.refusedVouchers;
async function ucWhyRefused(r) {
  try {
    const have = await existingLedgers([r.note.customer_email]);
    if (![...have].length) return `Tally refused this voucher: the customer ledger "${r.note.customer_email}" does not exist in Tally (the rest of its batch was posted without it) — Fetch again to retry it`;
  } catch { /* fall through to the general reason */ }
  return 'Tally refused this voucher (the rest of its batch was posted without it) — Tally\'s own reason is in its import log (tally.imp)';
}
const ucLog = (what, sent, reply) => {
  try { appendFileSync(join(HERE, 'data', 'uc-import.log'), `${JSON.stringify({ at: new Date().toISOString(), what, sent: sent.map((v) => v.vouchernumber), reply })}\n`); } catch { /* best effort */ }
};

// `postDate` (YYYY-MM-DD, optional): every voucher is dated that day instead of its own Unicommerce invoice date.
async function ucCreateBatch(invoices, testMode, postDate = null) {
  const byInvoice = new Map(S.ucReport.rows.map((r) => [r.invoice, r]));
  const list = invoices.map((i) => byInvoice.get(i)).filter((r) => r && r.status === 'ready');
  const company = S.ucReport.company;
  S.ucStopAsked = false;
  S.ucJob = { type: 'create', running: true, done: 0, total: list.length, message: 'Preparing to post…', error: '' };
  const result = { created: 0, failed: 0, stopped: false, company, testMode };
  try {
    ucBusy = true;

    // 1) Fresh duplicate check across the whole set in one scoped call, not one per voucher.
    const taken = await ucTakenNumbers(company, S.ucReport.from, S.ucReport.to);
    for (const [k, v] of await ucTakenLater(company, S.ucReport.from, S.ucReport.to)) if (!taken.has(k)) taken.set(k, v);   // posted under another date
    // ...and the order-number check again, fresh: the order already on a live Sales invoice in Tally, or twice in this posting.
    const byOrder = ucsales.invoicesByOrder(taken), postingOrders = new Map();
    const toPost = [];
    for (const r of list) {
      if (taken.has(r.invoice)) { r.status = 'intally'; r.tally_cancelled = taken.get(r.invoice).cancelled; continue; }
      const ok = ucsales.orderKey(r.sale_order_number);
      const clash = ucsales.orderAlreadyInvoiced(r.invoice, r.sale_order_number, byOrder)
        || (ok && postingOrders.has(ok) ? ucsales.orderTwiceInList(r.invoice, r.sale_order_number, new Map([[ok, [postingOrders.get(ok)]]])) : null);
      if (clash) { r.status = 'failed'; r.failure = clash; result.failed++; continue; }
      if (ok) postingOrders.set(ok, r.invoice);
      const d = postDate ? ymd8(postDate) : ucTallyDate(r.date);
      if (!d) { r.status = 'failed'; r.failure = `unrecognised date "${r.date}"`; result.failed++; continue; }
      r._tallyDate = d;
      toPost.push(r);
    }

    // 2) Customer ledgers: check which of the distinct emails already exist (chunked — existingLedgers
    // builds one big OR formula and does not chunk internally), then batch-create whatever is missing,
    // then prove it with a batched re-check. Never trust the import response alone.
    S.ucJob.message = `Checking customer ledgers for ${toPost.length} order(s)…`;
    const emails = [...new Set(toPost.map((r) => r.note.customer_email))];
    // Case-insensitive, done in JS against the full ledger list (see allLedgerNamesByLower) — not a
    // Tally-side filter. Corrects each order's party name to Tally's actual casing before anything is
    // built or posted, so the voucher's party reference matches exactly.
    const ciMap = await allLedgerNamesByLower();
    // Tally also treats names that differ only by dots, hyphens or spaces as the same ledger (live test
    // 2026-10-29: "jason.p.samuel@gmail.com" is rejected as a duplicate of "jasonpsamuel@gmail.com"), so
    // a customer who now writes their address with dots must post to the ledger already there, not
    // try to create a second one. Used only when exactly one ledger has that loose spelling.
    const looseKey = (s) => s.toLowerCase().replace(/[.\-\s]/g, '');
    const looseMap = new Map();
    for (const real of ciMap.values()) {
      const k = looseKey(real);
      looseMap.set(k, looseMap.has(k) ? null : real);
    }
    const ledgerFor = (email) => ciMap.get(email.toLowerCase()) || looseMap.get(looseKey(email)) || null;
    for (const r of toPost) {
      const real = ledgerFor(r.note.customer_email);
      if (real && real !== r.note.customer_email) r.note.customer_email = real;
    }
    const missingEmails = emails.filter((e) => !ledgerFor(e));
    if (missingEmails.length) {
      S.ucJob.message = `Creating ${missingEmails.length} new customer ledger(s)…`;
      const byEmail = new Map(toPost.map((r) => [r.note.customer_email, r]));
      for (let i = 0; i < missingEmails.length; i += 50) {
        const chunk = missingEmails.slice(i, i + 50).map((email) => {
          const r = byEmail.get(email), n = r.note;
          return ucsales.buildCustomerLedger({ email, name: n.customer_name, mobile: n.customer_mobile, state: n.billing_state, addressLines: n.billing_address, gstin: n.customer_gstin, gstRegistrationType: n.gst_registration_type, dateYmd: r._tallyDate });
        });
        await importMasters(chunk);
      }
      const confirmed = new Set();
      for (let i = 0; i < missingEmails.length; i += 150) for (const n of await existingLedgers(missingEmails.slice(i, i + 150))) confirmed.add(n);
      const stillMissing = new Set(missingEmails.filter((e) => !confirmed.has(e)));
      if (stillMissing.size) {
        for (let i = toPost.length - 1; i >= 0; i--) {
          if (stillMissing.has(toPost[i].note.customer_email)) {
            toPost[i].status = 'failed'; toPost[i].failure = `customer ledger "${toPost[i].note.customer_email}" could not be created`;
            result.failed++; toPost.splice(i, 1);
          }
        }
      }
    }

    // 2b) Deliberately removed (2026-10-16): existing customer ledgers are left exactly as they are,
    // even when an order's address differs from what's on file. No alter, no new address entry.

    // 2c) Payments first? A payment journal booked before this invoice holds the order's bill as an open New Ref: the invoice is
    // then an Agst Ref against it (never a second New Ref of the same name). Read once per run, the whole year so far.
    let paidFirst = null;
    try {
      S.ucJob.message = 'Looking for payments already booked in Tally…';
      paidFirst = indexNewRefJournals(await billScan('Journal', (m) => { S.ucJob.message = m; }));
    } catch (err) { result.billCheckError = `Payments could not be read from Tally (${err.message}) — invoices posted with a New Ref bill as before.`; }
    const billTypeOf = (r) => (paidFirst && r.note.sale_order_number ? invoiceBillType(paidFirst.get(billKey(r.note.customer_email, r.note.sale_order_number)), r._tallyDate) : 'New Ref');
    result.billCheck = { checked: Boolean(paidFirst), settlesAPayment: paidFirst ? toPost.filter((r) => billTypeOf(r) === 'Agst Ref').length : 0 };

    // 3) Post and verify in batches.
    S.ucJob.total = toPost.length;
    let lastCompanyCheck = 0;
    for (let i = 0; i < toPost.length; i += UC_BATCH_SIZE) {
      if (S.ucStopAsked) { result.stopped = true; break; }
      if (Date.now() - lastCompanyCheck > UC_COMPANY_CHECK_INTERVAL) {
        const fresh = await ucTallyContext();
        if (fresh.company !== company) { result.stopped = true; result.companyChanged = `Tally's open company changed to "${fresh.company}". Check it is the right one, then try again.`; break; }
        lastCompanyCheck = Date.now();
      }
      let batch = toPost.slice(i, i + UC_BATCH_SIZE);
      for (const r of batch) r.status = 'posting';
      S.ucJob.message = `Posting ${i + 1}-${Math.min(i + UC_BATCH_SIZE, toPost.length)} of ${toPost.length}…`;

      const build = (list) => list.map((r) => ucsales.buildSalesVoucher({ voucherNumber: r.invoice, date: r._tallyDate, note: r.note, billType: billTypeOf(r) }));
      let vouchers = build(batch);
      let reply = null;
      const t0 = Date.now();
      try {
        reply = await importVouchers(vouchers); ucLog(`Sales batch of ${vouchers.length} (${((Date.now() - t0) / 1000).toFixed(1)} s)`, vouchers, reply);
        // One bad voucher makes Tally refuse the whole batch (2026-11-30: a missing customer ledger on one order left 39 good ones "not found in
        // Tally after import"). The voucher(s) Tally names are set aside with the reason, and the rest is sent again (up to 3 rounds).
        for (let round = 0; round < 3; round++) {
          const bad = ucCulprits(reply), culprits = batch.filter((r) => bad.has(r.invoice));
          if (!culprits.length || culprits.length === batch.length) break;
          for (const r of culprits) { r.status = 'failed'; r.failure = await ucWhyRefused(r); result.failed++; S.ucJob.done++; }
          batch = batch.filter((r) => !bad.has(r.invoice));
          vouchers = build(batch);
          reply = await importVouchers(vouchers); ucLog(`Sales batch re-sent without ${[...bad].join(', ')} (${vouchers.length})`, vouchers, reply);
        }
      }
      catch (err) {
        // Tally did not answer (hung, or closed). Some of this batch may still land in it, so none of these is called a failure
        // for certain: they are shown as failed with the reason, and the next Fetch finds the ones that did land ("already in Tally").
        for (const r of batch) { r.status = 'failed'; r.failure = `Tally did not answer this batch (${err.message}) — check Tally, then Fetch again: any that landed show as already in Tally`; result.failed++; }
        S.ucJob.done += batch.length;
        result.stopped = true;
        result.tallyStuck = `Tally stopped answering at voucher ${i + 1} of ${toPost.length} (${err.message}). Stopped there so nothing more is sent into it. Let Tally finish or restart it, then Fetch again and post the rest.`;
        break;
      }

      // Batched read-back, scoped to the report's date range, <=200 numbers per call.
      const numbers = batch.map((r) => r.invoice);
      const backByNumber = new Map();
      for (let j = 0; j < numbers.length; j += 200) {
        for (const v of await readSalesVouchersBatch(numbers.slice(j, j + 200), postDate ? ymd8(postDate) : S.ucReport.from.replace(/-/g, ''), postDate ? ymd8(postDate) : S.ucReport.to.replace(/-/g, ''))) {
          backByNumber.set(v.voucherNumber, backByNumber.has(v.voucherNumber) ? 'DUPLICATE' : v);
        }
      }

      for (const r of batch) {
        const back = backByNumber.get(r.invoice);
        if (!back || back === 'DUPLICATE') {
          // Tally's JSON reply only counts errors; its reason is in data/uc-import.log (the voucher and the reply),
          // and an XML import of that voucher returns it in words (LINEERROR) — "Stock Item '...' does not exist!".
          const errs = reply?.data?.import_result?.errors ?? reply?.error_list?.[0]?.data?.import_result?.errors ?? reply?.import_result?.errors;
          r.status = 'failed'; r.failure = back === 'DUPLICATE' ? 'multiple vouchers with this number — check Tally'
            : `not found in Tally after import${errs ? ` — Tally refused it (${errs} error${errs > 1 ? 's' : ''} in this batch; see data/uc-import.log)` : ''}`;
          result.failed++; continue;
        }
        const partyLine = back.ledgers.find((l) => l.ledger === r.note.customer_email);
        const checks = [];
        if (back.party !== r.note.customer_email) checks.push(`party is "${back.party}"`);
        if (!partyLine || Math.abs(Math.abs(partyLine.amount) - r.note.party_amount) > 0.02) checks.push(`party amount is ${partyLine ? Math.abs(partyLine.amount) : 'missing'}, expected ${r.note.party_amount}`);
        if (back.items.length !== r.note.lines.length) checks.push(`${back.items.length} item line(s), expected ${r.note.lines.length}`);

        const id = ucStore.insertSale({
          voucher_number: r.invoice, voucher_date: `${r._tallyDate.slice(0, 4)}-${r._tallyDate.slice(4, 6)}-${r._tallyDate.slice(6, 8)}`, company,
          sale_order_no: r.note.sale_order_number, customer_email: r.note.customer_email, amount: r.note.party_amount,
          note: { ...r.note, checks }, test_mode: testMode,
        });
        result.created++;
        taken.set(r.invoice, { cancelled: false, type: ucsales.VOUCHER_TYPE, date: r._tallyDate });   // ucTakenNumbers returns a Map
        r.status = 'done'; r.created = { voucherNumber: r.invoice, id, checks };
      }
      S.ucJob.done += batch.length;
      // Breathing room for Tally between batches, and a longer rest every UC_REST_EVERY vouchers.
      if (i + UC_BATCH_SIZE < toPost.length && !S.ucStopAsked) {
        const restNow = UC_REST_EVERY > 0 && Math.floor((i + UC_BATCH_SIZE) / UC_REST_EVERY) > Math.floor(i / UC_REST_EVERY);
        if (restNow && UC_REST_MS > 0) await ucRest(UC_REST_MS, `Resting Tally after ${S.ucJob.done} of ${toPost.length}`);
        else if (UC_BATCH_PAUSE_MS > 0) await sleepMs(UC_BATCH_PAUSE_MS);
      }
    }
  } catch (err) {
    S.ucJob.error = err.message;
  } finally {
    ucBusy = false;
    for (const r of S.ucReport.rows) if (r.status === 'posting') r.status = 'ready';
    Object.assign(S.ucReport, ucCount(S.ucReport.rows));
    const left = list.filter((r) => r.status === 'ready').length;
    S.ucJob = { type: 'create', running: false, done: S.ucJob.done, total: S.ucJob.total || list.length, error: S.ucJob.error || result.companyChanged || result.tallyStuck || '', result,
      message: `Created ${result.created} Sales voucher(s) in ${company}${testMode ? ' (TEST)' : ''}.`
        + (result.failed ? ` ${result.failed} not posted.` : '') + (left ? ` ${left} not attempted (stopped).` : '')
        };
  }
}

// YYYY-MM-DD that is a real calendar day (refuses 2026-02-31 and 2026-13-01, which Date would roll over or reject).
const isRealDay = (iso) => { const d = new Date(`${iso}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso; };

async function handleUcSales(url, req, res) {
  const p = url.pathname.slice('/api/uc'.length);
  const q = (k) => url.searchParams.get(k) || '';

  if (p === '/build' && req.method === 'POST') {
    const { from, to } = await readBody(req);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) return json(res, 400, { error: 'pick a date range (from ≤ to)' });
    if (!uc.configured()) return json(res, 409, { error: 'Unicommerce is not configured — set UNICOMMERCE_* in .env' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    ucBuild(from, to);
    return json(res, 202, { started: true });
  }
  // The list the page draws: only what its table, search and Excel use. A report of 75,000 orders (Apr-Jun 2026) with each
  // order's raw Unicommerce columns was ~hundreds of MB of JSON and froze the browser tab ("Page Unresponsive", 2026-11-04);
  // the full order (ledger lines, tax) comes from /row when View is pressed.
  if (p === '/rows') {
    const r = S.ucReport;
    if (!r) return json(res, 200, { rows: [] });
    const slim = (o) => ({
      invoice: o.invoice, sale_order_number: o.sale_order_number, customer_name: o.customer_name, customer_email: o.customer_email, date: o.date,
      status: o.status, office: o.office, tally_cancelled: o.tally_cancelled, problems: o.problems, warnings: o.warnings, error: o.error, failure: o.failure, created: o.created,
      note: o.note ? { party_amount: o.note.party_amount } : null,
      rows: (o.rows || []).map((x) => ({ 'Product Name': x['Product Name'], Qty: x['Qty'] })),
    });
    return json(res, 200, { ...r, rows: r.rows.map(slim) });
  }
  if (p === '/row') {
    const o = S.ucReport?.rows.find((x) => x.invoice === q('invoice'));
    if (!o) return json(res, 404, { error: 'that order is not in the fetched list — press Fetch again' });
    const { masters, rows, ...rest } = o;
    return json(res, 200, rest);
  }
  if (p === '/create-batch' && req.method === 'POST') {
    const { invoices, testMode, postDate } = await readBody(req);
    if (!S.ucReport) return json(res, 409, { error: 'press Fetch first' });
    if (postDate != null && (!/^\d{4}-\d{2}-\d{2}$/.test(String(postDate)) || !isRealDay(String(postDate)))) return json(res, 400, { error: 'Post on date is not a valid date' });
    if (postDate && String(postDate) > new Date().toISOString().slice(0, 10)) return json(res, 400, { error: 'Post on date is in the future' });
    if (!Array.isArray(invoices) || !invoices.length) return json(res, 400, { error: 'tick at least one ready order' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    ucBusy = true;
    let company;
    try { company = await activeCompany(); } finally { ucBusy = false; }
    if (company !== S.ucReport.company) return json(res, 409, { error: `This list is for "${S.ucReport.company}" but Tally has "${company || 'no company'}" in front. Bring "${S.ucReport.company}" to the front in Tally, then post.` });
    ucCreateBatch(invoices.map(String), testMode === true, postDate ? String(postDate) : null);
    return json(res, 202, { started: true });
  }
  if (p === '/stop' && req.method === 'POST') { S.ucStopAsked = true; return json(res, 200, { stopping: true }); }
  if (p === '/history') return json(res, 200, { rows: ucStore.listSales({ q: q('q'), from: q('from'), to: q('to'), limit: q('limit') || 200 }) });
  if (p === '/note') {
    const n = ucStore.getSale(Number(q('id')));
    return n ? json(res, 200, n) : json(res, 404, { error: 'sale not found' });
  }
  return json(res, 404, { error: 'not found' });
}

// --- E-Way Bill / E-Invoice ----------------------------------------------------------------------
// Fetch reads the range's Sales vouchers from Tally (one day per request), then closed / returned /
// portal status from Supabase. Close and the list never touch Tally; Check portal does (it re-reads
// the invoice days of the portal bills), so it runs as a job holding the Tally-busy flag.
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const gstSummary = (r) => r && { builtAt: r.builtAt, from: r.from, to: r.to, company: r.company, counts: r.counts,
  missingCounts: r.missingCounts, warnings: r.warnings, portalDays: r.portalDays || null };

async function gstBuild(kind, from, to) {
  const t0 = Date.now();
  const days = gst.isoDays(from, to);
  S.gstJob[kind] = { type: 'build', running: true, done: 0, total: days.length, message: 'Reading sales vouchers from Tally…', error: '' };
  try {
    const company = await activeCompany();
    if (!company) throw new Error('No company is open in Tally.');
    const vouchers = await gst.readTally(days, (done) => {
      S.gstJob[kind].done = done;
      S.gstJob[kind].message = `Reading sales vouchers from Tally — day ${done} of ${days.length}…`;
    });
    S.gstJob[kind].message = 'Checking closed, returned and portal status in Supabase…';
    const r = S.gstReport[kind] = await gst.buildReport(kind, from, to, vouchers, company);
    const { label } = gst.KINDS[kind];
    S.gstJob[kind] = { type: 'build', running: false, error: '',
      message: `Fetched in ${Math.round((Date.now() - t0) / 1000)} s — ${r.vouchersRead} sales vouchers read: `
        + `${r.counts.all} ${label}(s), ${r.counts.pending} open (${r.counts.overdue} overdue), ${r.missingCounts.missing} missing.` };
  } catch (err) {
    S.gstJob[kind] = { type: 'build', running: false, message: '', error: err.message };
  }
}

async function gstPortal(from, to) {
  S.gstJob.ewb = { type: 'portal', running: true, done: 0, total: 0, message: 'Checking the GSP portal…', error: '' };
  try {
    const result = await gst.portalCheck(from, to, {
      readDays: (days) => gst.readTally(days),
      onProgress: (message) => { S.gstJob.ewb.message = message; },
    });
    if (S.gstReport.ewb) await gst.enrich(S.gstReport.ewb);   // show the saved results on the list (Supabase only)
    const c = result.calls;
    const bits = [`${result.bills} e-Way Bill(s) on the portal`,
      result.notInTally ? `${result.notInTally} NOT in Tally: ${result.notInTallyList.join(', ')}` : 'every one of them is in Tally',
      `${c.thisCheck} paid GSP call(s) this check (${c.today} today, ${c.total} in total)`];
    const empty = result.perDay.filter((d) => d.note);
    if (empty.length) bits.push(`no list for ${empty.map((d) => `${d.date} (${d.note})`).join(', ')}`);
    S.gstJob.ewb = { type: 'portal', running: false, error: '', result, message: `Portal check: ${bits.join(' — ')}.` };
  } catch (err) {
    if (S.gstReport.ewb) await gst.enrich(S.gstReport.ewb).catch(() => {});   // days pulled before a failure are saved
    S.gstJob.ewb = { type: 'portal', running: false, message: '', error: `Portal check failed: ${err.message}` };
  }
}

// Scheduled BlueDart check. Every BLUEDART_AUTO_MINUTES (15): read the last BLUEDART_AUTO_DAYS (14) of
// Sales vouchers from Tally (~1.6 s a day), and close every open e-Way Bill / e-Invoice whose AWB the
// BlueDart manifest shows dispatched. Never overlaps another Tally job: if Tally is busy it tries again
// a minute later. Tally closed or no company open -> skipped until the next round.
const AUTO_MINUTES = Math.max(5, Number(process.env.BLUEDART_AUTO_MINUTES) || 15);
const AUTO_DAYS = Math.min(gst.MAX_DAYS, Math.max(1, Number(process.env.BLUEDART_AUTO_DAYS) || 14));
const gstAuto = { everyMinutes: AUTO_MINUTES, days: AUTO_DAYS, lastRun: null, result: null, error: null,
  nextRun: Date.now() + 2 * 60e3 };

async function gstAutoTick() {
  if (gstAutoBusy || Date.now() < gstAuto.nextRun) return;
  const later = () => { gstAuto.lastRun = new Date().toISOString(); gstAuto.nextRun = Date.now() + AUTO_MINUTES * 60e3; };
  if (!gst.autoConfigured()) { gstAuto.error = 'BlueDart or Supabase not configured in .env'; return later(); }
  if (tallyBusy()) return;   // another job holds Tally: try again next minute
  gstAutoBusy = true;
  try {
    // Headphone Zone by name — never the books of a Ferrari Video that happens to be in front (with FV in front this job saw 2 open bills
    // instead of Headphone Zone's and closed none, 2026-11-30).
    const { name: pin, error: pinError } = await hzPin();
    if (pinError) throw new Error(pinError);
    const to = gst.istToday();
    const d = new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - (AUTO_DAYS - 1));
    const from = d.toISOString().slice(0, 10);
    const vouchers = await withCompany(pin, async () => {
      let company;
      if (!(await ping()) || !(company = await activeCompany())) throw new Error('Tally is not running or no company is open');
      await periodGuard(to);
      const v = await gst.readTally(gst.isoDays(from, to));
      snapshotSave(company, v);   // what the 09:00 mail uses when Tally is not open then
      return v;
    });
    gstAutoBusy = false;   // the rest is Supabase + BigQuery only
    const r = await gst.autoCloseDispatched(vouchers);
    gstAuto.result = { ...r, from, to };
    gstAuto.error = null;
    if (r.closed) console.log(`BlueDart check: closed ${r.closed} — ${r.closedList.join(', ')}`);
    for (const rep of Object.values(S.gstReport)) if (rep) await gst.enrich(rep);   // show it on the lists
  } catch (err) {
    gstAuto.error = err.message;
    console.log(`BlueDart check failed: ${err.message}`);
  } finally {
    gstAutoBusy = false;
    later();
  }
}
setInterval(() => { gstAutoTick().catch(() => {}); }, 60e3);

// --- Daily dispatch report mail -------------------------------------------------------------------
// When DISPATCH_MAIL=on, at DISPATCH_MAIL_TIME (10:00 IST) every day, for what was CREATED yesterday — NOT
// today: the e-Way Bills / e-Invoices made yesterday (by the portal's / IRN time, whatever the invoice date) not yet dispatched, the
// portal bills not in Tally, and yesterday's invoices still missing one. Check the e-Way Bills against the GSP portal ONCE (paid; a day pulled after it ended is never pulled again, so
// normally 1 call a day), close what BlueDart has dispatched, then mail the PDF. Replaces dispatch_email.py, which only
// compared Tally as of the last evening's sync and never touched the portal.
// The mail is due at DISPATCH_MAIL_TIME (10:00 IST, when Tally is open). Tally is read live. If Tally is not open then, nothing is sent
// and the app checks again every minute until it is (the mail goes the moment it is up); still closed at DISPATCH_MAIL_WAIT_UNTIL (13:00)
// -> one "NOT SENT" notice and nothing more that day. (The last read of Tally, snapshotSave, is only used by a hand-run test.)
// The day's mail is done once and remembered (data/dispatch-mail.json), so a restart neither repeats nor skips it. A failure with Tally
// open (GSP or SMTP down) is tried again every 10 min, three times, then a "NOT SENT" mail goes out instead of silence.
const DM_FILE = join(HERE, 'data', 'dispatch-mail.json');
const SNAP_FILE = join(HERE, 'data', 'tally-gst-snapshot.json');
// Tally is read this many invoice days back (ending yesterday): a document made yesterday can sit on an older invoice.
const DM_READ_DAYS = Math.min(gst.MAX_DAYS, Math.max(1, Number(process.env.DISPATCH_MAIL_READ_DAYS) || 14));
const SNAP_MAX_AGE = 72 * 3600e3;   // a longer-ago Tally read is not used: the report would be about the wrong days
const dm = { enabled: dmail.enabled(), time: process.env.DISPATCH_MAIL_TIME || '10:00', doneDate: null, lastSent: null, error: null, attempts: 0, nextTry: 0, running: false, last: null };
try { const saved = JSON.parse(readFileSync(DM_FILE, 'utf8')); dm.doneDate = saved.doneDate || null; dm.lastSent = saved.lastSent || null; } catch { /* first run */ }
const dmSave = () => { try { writeFileSync(`${DM_FILE}.tmp`, JSON.stringify({ doneDate: dm.doneDate, lastSent: dm.lastSent })); renameSync(`${DM_FILE}.tmp`, DM_FILE); } catch { /* best effort */ } };
// Another copy of the app on this PC (an old process that was never stopped, a second start) shares data/dispatch-mail.json and must
// not mail the same day again: the day's state is read fresh from the file before every decision, and a lock file (exclusive create;
// one older than 30 min is a crashed run) keeps two copies from sending in the same minute. 2026-11-16: a "NOT SENT" mail went out
// at 10:39, after the real report had already been sent at 09:42.
const DM_LOCK = join(HERE, 'data', 'dispatch-mail.lock');
function dmReload() {
  try { const s = JSON.parse(readFileSync(DM_FILE, 'utf8')); if (s.doneDate && (!dm.doneDate || s.doneDate > dm.doneDate)) { dm.doneDate = s.doneDate; dm.lastSent = s.lastSent || dm.lastSent; } } catch { /* no file yet */ }
}
function dmClaim() {
  try { writeFileSync(DM_LOCK, String(Date.now()), { flag: 'wx' }); return true; } catch { /* held: by whom, and for how long? */ }
  try { if (Date.now() - Number(readFileSync(DM_LOCK, 'utf8')) > 30 * 60e3) { writeFileSync(DM_LOCK, String(Date.now())); return true; } } catch { /* gone, or unreadable */ }
  return false;
}
const dmRelease = () => { try { unlinkSync(DM_LOCK); } catch { /* already gone */ } };
const shiftIso = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// The last read of Tally's GST documents, kept every time the app reads Tally for the BlueDart check — only the days the mail can use.
function snapshotSave(company, vouchers) {
  const keep = shiftIso(gst.istToday(), -(DM_READ_DAYS + 2));
  try { writeFileSync(`${SNAP_FILE}.tmp`, JSON.stringify({ at: new Date().toISOString(), company, vouchers: vouchers.filter((v) => v.date >= keep) })); renameSync(`${SNAP_FILE}.tmp`, SNAP_FILE); } catch { /* best effort */ }
}
const snapshotLoad = () => { try { return JSON.parse(readFileSync(SNAP_FILE, 'utf8')); } catch { return null; } };

// send:false writes data/dispatch-mail-preview.html and the PDF and mails nothing; pull:false skips the paid GSP call (saved portal
// data only); offline:true behaves as if Tally were closed (to try that path while it is open); live:true (the daily mail) never
// falls back to the last read of Tally: no Tally, no report.
async function dispatchMailRun({ send = true, pull = true, to = null, offline = false, live = false } = {}) {
  const t0 = Date.now(), today = gst.istToday(), last = shiftIso(today, -1), from = shiftIso(today, -DM_READ_DAYS);   // the report day is yesterday, never today; `from` is how far back Tally is read
  let vouchers, company, tallyAsOf = null, portal = null, portalError = '';
  dmBusy = true;
  try {
    // The mail is about Headphone Zone: its Tally reads name that company, whatever is in front.
    const pin = !offline && (await ping()) ? (await hzPin()).name : null;
    await withCompany(pin, async () => {
    if (!offline && (await ping())) company = await activeCompany();
    if (company) {
      await periodGuard(last);
      vouchers = await gst.readTally(gst.isoDays(from, last));
    } else {
      // Tally is not open (it is not, at 09:00): its side is the last read the app made while it was.
      if (live) throw new Error('Tally is not open');
      const snap = snapshotLoad();
      if (!snap || Date.now() - Date.parse(snap.at) > SNAP_MAX_AGE) throw new Error('Tally is not open, and the app has no recent Tally read to use instead');
      vouchers = snap.vouchers.filter((v) => v.date >= from && v.date <= last); company = snap.company; tallyAsOf = snap.at;
    }
    if (pull) {
      const have = new Set(gst.isoDays(from, last));   // the portal day is yesterday alone; Tally's days are already read
      try {
        // Live: the days are already read, only a bill's invoice date outside them costs another Tally read.
        // Not live: the portal list is only pulled and saved — Tally cannot be asked whether each bill is in it.
        portal = await gst.portalCheck(last, last, {
          pullOnly: Boolean(tallyAsOf),
          readDays: async (days) => [...vouchers.filter((v) => days.includes(v.date)), ...(await gst.readTally(days.filter((d) => !have.has(d))))],
        });
      } catch (err) { portalError = err.message; }   // the report still goes, saying plainly that it is Tally only
    }
    });
  } finally { dmBusy = false; }   // the rest is Supabase, BigQuery and the mail server

  let closed = null;
  try { if (gst.autoConfigured()) closed = await gst.autoCloseDispatched(vouchers); } catch (err) { console.log(`Dispatch mail: closing dispatched documents failed: ${err.message}`); }
  const reports = {};
  for (const kind of Object.keys(gst.KINDS)) reports[kind] = await gst.buildReport(kind, last, last, vouchers, company);
  const now = new Date(), day = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const mail = dmail.render({ reports, portal, portalError, portalSkipped: !pull, closed, tallyAsOf, day: last, now });
  const pdf = await dmail.buildPdf(mail.pdfHtml, join(HERE, 'data', `dispatch_status_${day}.pdf`), now);
  const out = { sent: false, to: [], summary: mail.summary, counts: mail.counts, pdf, reportDay: last, tallyReadFrom: from, tallyAsOf, portalChecked: Boolean(portal), portalError, gspCalls: portal?.calls?.thisCheck ?? 0,
    notInTally: portal?.notInTally ?? 0, closedByBluedart: closed?.closed ?? 0, seconds: Math.round((Date.now() - t0) / 1000) };
  if (send) {
    out.to = dmail.recipients(to || undefined);
    if (!dmail.configured()) throw new Error('mail is not set up — SMTP_HOST, SMTP_USER, SMTP_PASSWORD and MAIL_TO are needed in .env');
    if (!out.to.length) throw new Error('no recipients');
    await dmail.send({ subject: mail.subject, summary: mail.summary, to: out.to, pdfPath: pdf, now });
    out.sent = true;
  } else {
    writeFileSync(join(HERE, 'data', 'dispatch-mail-preview.html'), mail.html);
    out.preview = join(HERE, 'data', 'dispatch-mail-preview.html');
  }
  return out;
}

async function dispatchMailTick() {
  if (!dm.enabled || dm.running || Date.now() < dm.nextTry) return;
  dmReload();   // what any copy of the app has already done today
  const today = gst.istToday();
  const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false }).split(':');
  const nowMin = Number(h) * 60 + Number(m);
  if (dm.doneDate === today || nowMin < dmail.dueMinutes()) return;   // done today, or not yet 10:00
  if (tallyBusy()) return;   // another job holds Tally: try again next minute
  // Tally must be open: check it every minute from the due time and send the moment it is up. Past the wait limit, ONE notice, then done for today.
  if (!(await ping())) {
    if (nowMin < dmail.waitUntilMinutes()) { dm.error = 'waiting for Tally to be opened'; return; }
    if (!dmClaim()) return;
    dm.running = true;
    try { await dmGiveUp(today, `Tally was not opened by ${process.env.DISPATCH_MAIL_WAIT_UNTIL || '13:00'}`); } finally { dm.running = false; dmRelease(); }
    return;
  }
  if (!dmClaim()) return;    // another copy of the app is sending it right now
  dm.running = true;
  try {
    const r = await dispatchMailRun({ send: true, pull: true, live: true });
    Object.assign(dm, { doneDate: today, lastSent: new Date().toISOString(), error: null, attempts: 0, last: r }); dmSave();
    console.log(`Dispatch mail sent to ${r.to.join(', ')} — ${r.summary}; portal ${r.portalChecked ? `checked (${r.gspCalls} GSP call(s), ${r.notInTally} not in Tally)` : `NOT checked${r.portalError ? ` (${r.portalError})` : ''}`}`);
  } catch (err) {
    dm.error = err.message;
    if (err.message === 'Tally is not open') return;   // it closed between the check and the read: keep waiting, not a failed attempt
    dm.attempts++; dm.nextTry = Date.now() + 10 * 60e3;
    console.log(`Dispatch mail attempt ${dm.attempts} failed: ${err.message}`);
    if (dm.attempts >= 3) await dmGiveUp(today, err.message);
  } finally { dm.running = false; dmRelease(); }
}
// The one "NOT SENT" notice of the day, and the day is closed. Not sent when the day's report already went out (another copy of the app).
async function dmGiveUp(today, reason) {
  dmReload();
  if (dm.doneDate !== today) {
    try { await dmail.sendFailure({ to: dmail.recipients(), reason }); } catch (e) { console.log(`Dispatch mail: the NOT SENT notice failed too: ${e.message}`); }
    dm.doneDate = today; dmSave();   // not tried again today
  }
  dm.attempts = 0;
}
setInterval(() => { dispatchMailTick().catch(() => {}); }, 60e3);

async function handleGst(url, req, res) {
  const p = url.pathname.slice('/api/gst'.length);
  const q = (k) => url.searchParams.get(k) || '';
  const kindOf = (k) => (gst.KINDS[k] ? k : null);

  if (p === '/build' && req.method === 'POST') {
    const { kind, from, to } = await readBody(req);
    if (!kindOf(kind)) return json(res, 400, { error: 'unknown tab' });
    if (!ISO.test(from || '') || !ISO.test(to || '') || from > to) return json(res, 400, { error: 'pick an invoice-date range (from ≤ to)' });
    if (gst.isoDays(from, to).length > gst.MAX_DAYS) return json(res, 400, { error: `at most ${gst.MAX_DAYS} days per Fetch` });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    try { await periodGuard(to < gst.istToday() ? to : gst.istToday()); } catch (err) { return json(res, err.status || 502, { error: err.message }); }
    gstBuild(kind, from, to);
    return json(res, 202, { started: true });
  }
  // Try the daily mail by hand. Default is a preview (nothing sent, no paid GSP call); send:true really mails MAIL_TO or `to`.
  if (p === '/mail-run' && req.method === 'POST') {
    const { send, pull, to, offline } = await readBody(req);
    if (dm.running || tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    dm.running = true;
    try { return json(res, 200, await dispatchMailRun({ send: send === true, pull: pull === true, to: to ? String(to) : null, offline: offline === true })); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { dm.running = false; }
  }
  if (p === '/rows') {
    const kind = kindOf(q('kind'));
    if (!kind) return json(res, 400, { error: 'unknown tab' });
    return json(res, 200, S.gstReport[kind] || { docs: [], missing: [] });
  }
  if (p === '/excel') {
    const kind = kindOf(q('kind')), r = kind && S.gstReport[kind];
    if (!r) return json(res, 409, { error: 'press Fetch first' });
    // With ?sub= / ?f= / ?q= (the sub-tab, status card and search the tab shows) the workbook holds just that list.
    const sp = url.searchParams, wantView = sp.has('sub') || sp.has('f') || sp.has('q');
    const sub = sp.get('sub') === 'missing' ? 'missing' : 'docs';
    const view = wantView ? gstView(r, { sub, filter: sp.get('f') || '', q: sp.get('q') || '' }) : null;
    const buffer = await gstReportToXlsx(view ? { ...r, [sub === 'missing' ? 'missing' : 'docs']: view.rows, viewNote: view.note } : r, view ? { sub } : {});
    const range = r.from === r.to ? r.from : `${r.from}-to-${r.to}`;
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${kind === 'ewb' ? 'eway-bills' : 'e-invoices'}-${range}${view ? `-${(sub === 'missing' ? 'missing-' : '') + (sp.get('f') || 'all')}` : ''}.xlsx"`,
    });
    return res.end(Buffer.from(buffer));
  }
  // Close — Supabase only, safe while Tally is busy. Name and reason are both required.
  if (p === '/close' && req.method === 'POST') {
    const { kind, list, id, who, reason } = await readBody(req);
    const r = kindOf(kind) && S.gstReport[kind];
    if (!r) return json(res, 409, { error: 'press Fetch first' });
    // The screen asks one thing (dispatched by / reason); who pressed Close is no longer asked — an older client that still sends a name keeps working.
    const name = String(who || '').trim().slice(0, 80) || 'HPZ app', why = String(reason || '').trim().slice(0, 500);
    if (!why) return json(res, 400, { error: 'say who it was dispatched by, or why it is closed' });
    try {
      const out = await gst.close(r, list === 'missing' ? 'missing' : 'docs', String(id), name, why);
      return json(res, 200, { ...out, counts: r.counts, missingCounts: r.missingCounts });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }
  // What a portal check for this range would pull (and cost) — Supabase only.
  if (p === '/portal-plan') {
    const from = q('from'), to = q('to');
    if (!ISO.test(from) || !ISO.test(to) || from > to) return json(res, 400, { error: 'pick a date range (from ≤ to)' });
    try { return json(res, 200, await gst.portalPlan(from, to)); }
    catch (err) {
      return json(res, 502, { error: /ewb_portal_check/.test(err.message)
        ? 'Saved portal checks are not set up — run update_ewb_portal_check.sql in the Supabase SQL editor. No GSP call was made.'
        : err.message });
    }
  }
  if (p === '/portal' && req.method === 'POST') {
    const { from, to } = await readBody(req);
    if (!ISO.test(from || '') || !ISO.test(to || '') || from > to) return json(res, 400, { error: 'pick a date range (from ≤ to)' });
    if (gst.isoDays(from, to).length > gst.PORTAL_MAX_DAYS) return json(res, 400, { error: `at most ${gst.PORTAL_MAX_DAYS} days per portal check` });
    if (to > gst.istToday()) return json(res, 400, { error: 'the range runs into the future' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    gstPortal(from, to);
    return json(res, 202, { started: true });
  }
  return json(res, 404, { error: 'not found' });
}

// --- Missing Invoice (Gap Ledger) -----------------------------------------------------------------
// Fetch reads the range's Sales-class voucher numbers from Tally one month at a time, then finds the
// gaps and checks them in Unicommerce (lib/missing.mjs). Changing the type or series re-analyses the
// vouchers already read — Unicommerce only, no Tally.
async function miRun(fn) {
  try { await fn(); } catch (err) { miBusy = false; S.miJob = { ...S.miJob, running: false, message: '', error: err.message }; }
}

async function miBuild(from, to) {
  const t0 = Date.now();
  const chunks = mi.monthChunks(from, to);
  S.miJob = { type: 'build', running: true, done: 0, total: chunks.length, message: 'Reading sales voucher numbers from Tally…', error: '' };
  await miRun(async () => {
    miBusy = true;
    let company, vouchers = [];
    try {
      company = await activeCompany();
      if (!company) throw new Error('No company is open in Tally.');
      for (let i = 0; i < chunks.length; i++) {
        S.miJob.message = `Reading sales voucher numbers from Tally — month ${i + 1} of ${chunks.length}…`;
        vouchers = vouchers.concat(await salesNumbersInRange(chunks[i][0], chunks[i][1]));
        S.miJob.done = i + 1;
      }
    } finally { miBusy = false; }
    if (!vouchers.length) throw new Error('Tally returned no sales vouchers for these dates — check the company open in Tally covers them.');
    const base = { from, to, company, vouchers, builtAt: new Date().toISOString() };
    S.miJob.message = 'Finding gaps and checking them in Unicommerce…';
    const a = await mi.analyze(base, { onProgress: (m) => { S.miJob.message = m; } });
    S.miReport = { ...base, ...a };
    S.miJob = { type: 'build', running: false, error: '', message: miDoneText(Date.now() - t0) };
  });
}

async function miAnalyze(type, series) {
  const t0 = Date.now();
  S.miJob = { type: 'analyze', running: true, done: 0, total: 0, message: 'Finding gaps and checking them in Unicommerce…', error: '' };
  await miRun(async () => {
    const a = await mi.analyze(S.miReport, { type, series, onProgress: (m) => { S.miJob.message = m; } });
    S.miReport = { ...S.miReport, ...a };
    S.miJob = { type: 'analyze', running: false, error: '', message: miDoneText(Date.now() - t0) };
  });
}

function miDoneText(ms) {
  const r = S.miReport, c = r.counts;
  return (r.ucNote ? `${r.ucNote} ` : '')
    + `Done in ${Math.round(ms / 1000)} s — ${r.scanned.toLocaleString('en-IN')} ${r.type} vouchers in ${r.series === '*' ? 'all series' : r.series}: `
    + `${c.missing} truly missing, ${c.tally} cancelled in Tally, ${c.uc} cancelled in Unicommerce.`;
}

async function handleMissing(url, req, res) {
  const p = url.pathname.slice('/api/mi'.length);
  const running = () => Boolean(S.miJob?.running);
  if (p === '/build' && req.method === 'POST') {
    const { from, to } = await readBody(req);
    if (!ISO.test(from || '') || !ISO.test(to || '') || from > to) return json(res, 400, { error: 'pick a date range (from ≤ to)' });
    if (gst.isoDays(from, to).length > mi.MAX_DAYS) return json(res, 400, { error: `at most ${mi.MAX_DAYS} days per Fetch` });
    if (running() || tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    try { await periodGuard(to < gst.istToday() ? to : gst.istToday()); } catch (err) { return json(res, err.status || 502, { error: err.message }); }
    miBuild(from, to);
    return json(res, 202, { started: true });
  }
  if (p === '/analyze' && req.method === 'POST') {
    const { type, series } = await readBody(req);
    if (!S.miReport) return json(res, 409, { error: 'press Fetch first' });
    if (running()) return json(res, 409, { error: 'still working on the last request — try again in a moment' });
    miAnalyze(String(type || ''), String(series || ''));
    return json(res, 202, { started: true });
  }
  if (p === '/rows') {
    if (!S.miReport) return json(res, 200, { rows: [] });
    const { vouchers, ...rest } = S.miReport;   // the raw voucher list stays on the server
    return json(res, 200, rest);
  }
  if (p === '/excel') {
    if (!S.miReport) return json(res, 409, { error: 'press Fetch first' });
    const sp = url.searchParams, view = sp.has('f') || sp.has('q') ? miView(S.miReport.rows, { filter: sp.get('f') || '', q: sp.get('q') || '' }) : null;
    const buffer = await missingInvoiceToXlsx(view ? { ...S.miReport, rows: view.rows, viewNote: view.note } : S.miReport);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="missing-invoices-${S.miReport.from}-to-${S.miReport.to}.xlsx"`,
    });
    return res.end(Buffer.from(buffer));
  }
  return json(res, 404, { error: 'not found' });
}

// --- Generate Report ---------------------------------------------------------------------------------
// One press runs every check for the financial year to date and puts the counts on one page: e-Way Bill and e-Invoice (read from
// Tally, status from Supabase), missing Sales invoice numbers, Unicommerce orders not in Tally by month, pending journals (RMS
// Stock Journals; the last matched Payment Gateway file) and the last COD / Payment Gateway journal in Tally. The steps that read
// Tally hold the Tally-busy flag; the Unicommerce ones do not. Each step fails on its own: its section says why, the rest still show.
const rpStopped = () => Boolean(S.rpStopAsked);
const rpCheckStop = () => { if (rpStopped()) throw new Error('stopped'); };
// Waits for `p`, but gives up at once (within a second) when Stop is pressed — for the long Unicommerce export.
function rpRace(p) {
  let timer;
  const stop = new Promise((_, rej) => { timer = setInterval(() => { if (rpStopped()) rej(new Error('stopped')); }, 1000); });
  return Promise.race([p, stop]).finally(() => clearInterval(timer));
}

const rpShift = (iso, n) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)).toISOString().slice(0, 10);

// test = true: the GST portal is not called (no GSP token, no paid call) — e-Way Bill comes from Tally alone; everything else as usual.
// The report is about the Headphone Zone books. Ferrari Video may be open (and in front) in the same Tally — then every read of the
// report is pinned to the other company by name, so FV's vouchers are never mistaken for HPZ's (2026-11-28: with FV in front,
// 1,25,391 sales showed as missing). Only the FV line (step 8) reads FV, by name.
// The company the Headphone Zone tabs READ, by name, whatever is in front in Tally: the open one unless that is Ferrari Video, then the
// other loaded company. -> { name } (null: nothing to pin, Tally says so itself) or { error } (only Ferrari Video is loaded).
// Only reads/Fetch jobs use it (PIN_REQUESTS). Posting is never pinned: it goes to the company in front and refuses unless that is the
// company the data was read for (the guards that say "bring X to the front").
async function hzPin() {
  try {
    const open = await activeCompany();
    if (!open || !/ferrari/i.test(open)) return { name: open || null };
    const other = (await loadedCompanies()).find((c) => !/ferrari/i.test(c));
    return other ? { name: other } : { error: 'Ferrari Video is the only company open in Tally. This tab is about Headphone Zone — open Headphone Zone Pvt Ltd Chennai too (it can stay behind FV) and try again.' };
  } catch { return { name: null }; }
}
const PIN_REQUESTS = new Set(['POST /api/build', 'POST /api/min/build', 'POST /api/cn/build', 'POST /api/uc/build', 'POST /api/mi/build', 'POST /api/gst/build', 'POST /api/gst/portal',
  'POST /api/cod/upload', 'POST /api/pg/run', 'POST /api/pg/check', 'GET /api/sj/movement-batches']);

async function rpBuild() {
  // Automatic, nothing to pick: the report reads Headphone Zone by name; only the sales-transfer line reads Ferrari Video.
  const { name, error } = await hzPin();
  if (error) { S.rpJob = { running: false, done: 0, total: 10, message: '', error }; return; }
  return withCompany(name, () => rpBuildIn());
}
async function rpBuildIn() {
  const t0 = Date.now();
  const today = gst.istToday(), { from, to } = ov.fyBounds(today);
  const R = S.rpReport = { builtAt: new Date().toISOString(), from, to, company: '', errors: {}, partial: true };
  S.rpJob = { running: true, done: 0, total: 10, message: 'Starting…', error: '' };
  S.rpStopAsked = false;
  const step = async (key, label, fn) => {
    if (rpStopped()) { R.errors[key] = 'stopped before this step'; return; }
    S.rpJob.message = label;
    try { await fn(); } catch (err) { R.errors[key] = rpStopped() ? 'stopped' : err.message; }
    S.rpJob.done++;
  };
  let miBase = null, taken = null, ctx = null;
  try {
    rpBusy = true;
    ctx = await ucTallyContext();
    R.company = ctx.company;
    // Missing Sales, Missing Invoice Numbers and Stock Journals look at the last two working days only (no Sundays); the e-Way Bill / e-Invoice
    // counts keep their own 7-day look. Tally is read from 3 days before the window, so a gap or an invoice booked a little later is seen.
    const days = ov.lastWorkingDays(today, 2);
    R.window = { from: days[0], to: days.at(-1), days };

    // 1) e-Way Bill and e-Invoice: how many are NOT CLOSED (open + overdue) among the documents of the last 7 days up to yesterday —
    // Tally plus the dispatch log. For the e-Way Bill the GST portal is checked first for the 2 most recent working days (Sundays skipped:
    // Check portal for them — at most a paid call for a day not pulled complete yet), the older days of the 7 use the saved portal results.
    await step('gst', 'E-Way Bill / E-Invoice: reading the last 7 days from Tally…', async () => {
      const y = rpShift(today, -1), weekFrom = rpShift(today, -7);
      const days = gst.isoDays(weekFrom, y);
      const vouchers = await gst.readTally(days, (d) => { rpCheckStop(); S.rpJob.message = `E-Way Bill / E-Invoice: reading Tally — day ${d} of ${days.length}…`; });
      const pdays = ov.lastWorkingDays(today, 2), pFrom = pdays[0], pTo = pdays.at(-1);
      let portalNote = '';
      try {
        const plan = await gst.portalPlan(pFrom, pTo, { refreshDaily: true, only: pdays });   // each day pulled again at most once a day
        if (plan.toFetch.length && !plan.gspConfigured) portalNote = 'The GST portal was not checked: TaxPro is not configured on this PC (TAXPRO_* in .env) — the saved portal results are used.';
        else {
          const have = new Set(days);
          const pr = await gst.portalCheck(pFrom, pTo, {
            refreshDaily: true, only: pdays,
            readDays: async (ds) => [...vouchers.filter((v) => ds.includes(v.date)), ...(await gst.readTally(ds.filter((d) => !have.has(d))))],
            onProgress: (m) => { rpCheckStop(); S.rpJob.message = 'E-Way Bill: ' + m; },
          });
          R.portalCheck = { from: pFrom, to: pTo, paidCalls: pr.calls?.thisCheck ?? 0, bills: pr.bills };
        }
      } catch (err) {
        if (rpStopped()) throw err;
        portalNote = `The GST portal check failed (${err.message}) — the saved portal results are used.`;
      }
      S.rpJob.message = 'E-Way Bill / E-Invoice: counting the ones not closed…';
      for (const kind of ['ewb', 'einv']) {
        rpCheckStop();
        const r = await gst.buildReport(kind, weekFrom, y, vouchers, ctx.company);
        // overdueList / missingList: what the counts are made of, for the screen only (the PDF and Excel keep the counts).
        const row = (d) => ({ voucher: d.voucher_number, date: d.voucher_date, party: d.party, doc: d.ref || d.id, note: d.cancel_note || (d.gsp_status === 'CNL' ? 'cancelled on the e-Way Bill portal' : '') });
        R[kind] = { from: weekFrom, to: y, notClosed: r.counts.pending, overdue: r.counts.overdue, missing: r.missingCounts?.missing || 0,
          warnings: [...(r.warnings || []), ...(kind === 'ewb' && portalNote ? [portalNote] : [])],
          // Cancelled on one side only (e-Way Bill: needs the portal data): on the portal but not in Tally, and the other way round.
          portalCancelledOnly: kind === 'ewb' ? gst.portalCancelledOnly(r.docs).map(row) : [],
          tallyCancelledOnly: kind === 'ewb' ? (r.docs || []).filter((d) => d.tally_cancelled && d.gsp_status && d.gsp_status !== 'CNL').map(row) : [],
          // On the GST portal but not in Tally (e-Way Bill only — the e-Invoice has no portal list): from the SAVED Check portal results, no portal call.
          notInTally: r.counts.notintally || 0,
          notInTallyList: (r.docs || []).filter((d) => d.portal?.state === 'not_in_tally' && ['open', 'overdue'].includes(d.status))
            .map((d) => ({ voucher: d.voucher_number, date: d.voucher_date, doc: d.ref || d.id, deadline: d.deadline, checkedAt: d.portal?.checked_at || null, status: d.status })),
          // key / doc_no / guid: what Close on the screen needs to write the same log row the e-Way Bill / e-Invoice tab writes.
          overdueList: (r.docs || []).filter((d) => d.status === 'overdue').map((d) => ({ key: d.id, doc_no: d.doc_no, voucher: d.voucher_number, date: d.voucher_date, party: d.party, doc: d.ref || d.id, deadline: d.deadline })),
          missingList: (r.missing || []).filter((m) => m.status === 'missing').map((m) => ({ key: m.guid, guid: m.guid, voucher: m.voucher_number, date: m.voucher_date, party: m.party, value: m.value, reason: m.reason })) };
      }
    });

    // 2) The year's Sales voucher numbers (all Sales-class types, cancelled ones flagged): the gaps and "is this order in Tally".
    await step('invoiceRead', 'Missing invoices: reading the recent voucher numbers from Tally…', async () => {
      const readFrom = rpShift(R.window.from, -3);
      const chunks = mi.monthChunks(readFrom, to);
      let vouchers = [];
      for (let i = 0; i < chunks.length; i++) {
        rpCheckStop();
        S.rpJob.message = `Missing invoices: reading voucher numbers from Tally — month ${i + 1} of ${chunks.length}…`;
        vouchers = vouchers.concat(await salesNumbersInRange(chunks[i][0], chunks[i][1]));
      }
      if (!vouchers.length) throw new Error('Tally returned no sales vouchers for this year — check the open company covers it.');
      miBase = { from: readFrom, to, company: ctx.company, vouchers, builtAt: new Date().toISOString() };
      taken = new Set(vouchers.map((v) => v.no));
    });

  } catch (err) {
    S.rpJob = { running: false, done: S.rpJob.done, total: 10, message: '', error: err.message };
    rpBusy = false; R.partial = false;
    return;
  } finally { rpBusy = false; }

  // 4) Pending Stock Journals from RMS's Movement of Stock (checked against Tally's journals; takes the Tally flag itself).
  await step('stock', 'Pending Stock Journals: reading RMS and checking Tally…', async () => {
    const all = (await rms.movementBatches()).batches;
    // Only what was logged in RMS on the window's days (IST).
    const istDay = (t) => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const batches = all.filter((b) => R.window.days.includes(istDay(b.logged_at)));
    for (const b of batches) for (const g of b.groups) Object.assign(g, movementRoute(g) || {});
    const t = await sjAnnotateBatches(batches);
    const entries = batches.flatMap((b) => b.groups.flatMap((g) => g.entries));
    R.stock = { batches: batches.length, entries: entries.length, checked: t.checked, note: t.checked ? '' : t.why,
      pending: t.checked ? entries.filter((e) => !(e.inTally || []).length).length : null,
      list: t.checked ? entries.filter((e) => !(e.inTally || []).length).map((e) => ({ reference: e.reference || e.source_ref_no || '', item: e.item, qty: e.qty })) : [] };
  });

  // 5) The gaps in the invoice numbers, checked in Unicommerce (no Tally).
  await step('invoices', 'Missing invoices: finding the gaps and checking them in Unicommerce…', async () => {
    if (!miBase) throw new Error('the voucher numbers could not be read from Tally (see the step above)');
    const a = await mi.analyze(miBase, { window: { from: R.window.from.replace(/-/g, ''), to: R.window.to.replace(/-/g, '') }, onProgress: (m) => { S.rpJob.message = `Missing invoices: ${m}`; }, shouldStop: rpStopped });
    rpCheckStop();   // stopped part-way: the Unicommerce lookups are incomplete, so nothing is shown rather than a wrong count
    const missing = a.rows.filter((x) => x.status === 'missing');
    R.invoices = { type: a.type, series: a.series, scanned: a.scanned, counts: a.counts, note: a.ucNote || '',
      list: missing.slice(0, 5000).map((x) => ({ id: x.id, date: x.date, month: x.month })), listTruncated: missing.length > 5000 };
  });

  // 6) Unicommerce orders of the window's days that are not in Tally (one small report: two days, not the year).
  await step('sales', 'Missing sales: fetching the Unicommerce report…', async () => {
    if (!uc.configured()) throw new Error('Unicommerce is not configured (UNICOMMERCE_* in .env)');
    if (!taken) throw new Error('the voucher numbers could not be read from Tally (see above), so nothing can be compared');
    const office = ucsales.officeOfCompany(ctx.company);
    const errors = [];
    let orders = 0, missing = 0, undated = 0, otherOffice = 0;
    const list = [];
    S.rpJob.message = `Missing sales: Unicommerce report ${R.window.from} to ${R.window.to}…`;
    try {
      const all = (await rpRace(uc.fetchSalesReport(R.window.from, R.window.to))).orders;
      const dated = all.filter((o) => R.window.days.includes(ov.isoOfOrder(o.date)) || !ov.isoOfOrder(o.date));
      const mine = dated.filter((o) => { const off = ucsales.orderOffice(o); return off === office || off === 'mixed'; });
      otherOffice = dated.length - mine.length;
      for (const o of mine) {
        if (!R.window.days.includes(ov.isoOfOrder(o.date))) { undated++; continue; }
        orders++;
        if (!taken.has(o.invoice)) { missing++; list.push({ invoice: o.invoice, order: o.saleOrderNumber || '', date: o.date || '', customer: o.customerName || '' }); }
      }
    } catch (err) {
      errors.push({ range: `${R.window.from} to ${R.window.to}`, message: rpStopped() ? 'stopped' : err.message });
    }
    R.sales = { office, orders, missing, undated, otherOfficeSkipped: otherOffice, errors, list };
  });

  // 8) BOEs posted in Ferrari Video whose sale to Headphone Zone has not been made (reads FV by name, whichever company is in front).
  await step('fvSales', 'No sales transfer to HPZ: reading Ferrari Video…', async () => {
    const fv = (lastSeen.companies || []).find((c) => /ferrari/i.test(c));
    if (!fv) { R.fvSales = { unsold: null, note: 'Ferrari Video is not open in Tally, so the sales transfer to HPZ was not checked.' }; return; }
    const r = await withCompany(fv, () => fvsale.boesWithoutSale(from, today));
    // Two kinds: no sale made to HPZ for the BOE at all, and a sale that was made but whose items/quantities differ from the purchase.
    const list = r.unsold.map((u) => ({ ...u, key: fvclose.keyOf(fv, u.number, u.date) }));
    let res = { company: fv, checked: r.checked, unsold: list.length,
      noSale: list.filter((u) => u.kind === 'nosale').length, mismatch: list.filter((u) => u.kind === 'mismatch').length, list };
    // Cases someone closed (with a remark) are left out for good.
    try { res = fvclose.withoutClosed(res, await fvclose.readClosed(fv)); }
    catch (err) { res.note = `Closed cases could not be read, so all cases are listed: ${err.message}`; }
    R.fvSales = res;
  });

  // 9) Picking & Packing of the last working day (yesterday; Saturday when that is a Sunday), from the Packing dashboard: the Combined
  // report (packing + picking per person per hour) and the hourly scans of every camera. Needs the web app set up (lib/packing.mjs).
  await step('packing', 'Picking & Packing: reading the Packing dashboard…', async () => {
    if (!packing.configured()) { R.packing = { note: 'Picking & Packing is not set up yet — PACKING_REPORT_URL and PACKING_REPORT_KEY are missing in .env (see ReportApi.js).' }; return; }
    R.packing = await rpRace(packing.fetchPackingReport(ov.packingDay(today)));
  });

  // 10) RMS Hourly Activity (D1, D3, D4) of the same day as the packing section: returns opened and inspections per hour, from RMS's own
  // numbers (its /hourly-activity link). Read-only.
  await step('rmsHourly', 'RMS Hourly Activity: reading RMS…', async () => {
    if (!rms.configured()) { R.rmsHourly = { note: 'RMS is not configured (RMS_API_URL / RMS_AGENT_SECRET in .env), so its Hourly Activity was not read.' }; return; }
    // RMS labels its answer with the day before (UTC of IST midnight): the numbers are for the day asked, so that is the date shown.
    const day = ov.packingDay(today);
    try { R.rmsHourly = { ...(await rpRace(rms.hourlyActivity(day))), date: day }; }
    catch (err) {
      if (err.status === 404) throw new Error('RMS has no hourly-activity link yet — the RMS update (RMS pull request #9) has to be merged and deployed first');
      throw err;
    }
  });

  // 11) Service Godown: units of RMS's Godown Dashboard (Chennai Service Godown) that have been there more than 10, 20 and 30 days — counts.
  await step('serviceGodown', 'Service Godown: reading RMS…', async () => {
    if (!rms.configured()) { R.serviceGodown = { note: 'RMS is not configured (RMS_API_URL / RMS_AGENT_SECRET in .env), so the Service Godown was not read.' }; return; }
    try {
      // Over 10 days (the list), and the counts over 20 and over 30 days.
      const [d10, d20, d30] = await rpRace(Promise.all([rms.serviceGodownAging(10), rms.serviceGodownAging(20), rms.serviceGodownAging(30)]));
      R.serviceGodown = { ...d10, over20: d20.over_threshold, over30: d30.over_threshold };
    }
    catch (err) {
      if (err.status === 404) throw new Error('RMS has no service-godown link yet — the RMS update (RMS pull request #10) has to be merged and deployed first');
      throw err;
    }
  });

  // 7) Payment Gateway journals still to import: from the last gateway file matched on that tab (no file = nothing to count).
  await step('gatewayPending', 'Pending Payment Gateway journals…', async () => {
    const g = S.pgReport;
    R.gatewayPending = g?.tally && !g.tally.error
      ? { file: g.fileName, label: g.label, matchedAt: g.builtAt, checkedAt: g.tally.checkedAt || null,
          missing: g.tally.missing, commissionMissing: g.tally.commission?.missing || 0, total: g.summary?.total ?? null,
          list: (g.rows || []).filter((x) => x.tally?.state === 'missing').slice(0, 500).map((x) => ({ ref: x.ref, kind: x.kind, date: x.date, amount: x.amount })) }
      : { file: g?.fileName || null, label: g?.label || null, missing: null, commissionMissing: null,
          note: g ? 'that file was not checked against Tally' : 'no Payment Gateway file has been matched in this session — match one on the Payment Gateway tab to count its pending journals' };
  });

  R.partial = false;
  S.rpJob = { running: false, done: S.rpJob.done, total: 10, error: '', message: (rpStopped() ? `Stopped after ${Math.round((Date.now() - t0) / 1000)} s — what is below is only what had finished.` : `Report ready in ${Math.round((Date.now() - t0) / 1000)} s.`)
    + (R.portalCheck ? ` GST portal checked for ${R.portalCheck.from} to ${R.portalCheck.to} (${R.portalCheck.paidCalls} paid call${R.portalCheck.paidCalls === 1 ? '' : 's'}).` : '')
    + (Object.keys(R.errors).length ? ` ${Object.keys(R.errors).length} part(s) could not be read — see the notes on the page.` : '') };
}

async function handleReport(url, req, res) {
  const p = url.pathname.slice('/api/rp'.length);
  if (p === '/build' && req.method === 'POST') {
    if (S.rpJob?.running) return json(res, 409, { error: 'The report is already being generated' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    if (!(await ping())) return json(res, 503, { error: 'Tally is not running' });
    rpBuild().catch((err) => { rpBusy = false; S.rpJob = { running: false, done: 0, total: 10, message: '', error: err.message }; });
    return json(res, 202, { started: true });
  }
  if (p === '/stop' && req.method === 'POST') { S.rpStopAsked = true; return json(res, 200, { ok: true }); }
  // Close one "No Sales Transfer Made to HPZ" case with a remark: it is saved for everyone and drops out of this report and every later one.
  if (p === '/fv-close' && req.method === 'POST') {
    const { key, remark } = await readBody(req);
    if (S.rpJob?.running) return json(res, 409, { error: 'the report is still being generated — close cases when it has finished' });
    const fv = S.rpReport?.fvSales, item = fv?.list?.find((x) => x.key === key);
    if (!item) return json(res, 409, { error: 'that case is not in the report on screen — generate the report again' });
    if (!String(remark || '').trim()) return json(res, 400, { error: 'write a remark: why is this case closed?' });
    try {
      const out = await fvclose.closeCase({ company: fv.company, number: item.number, date: item.date, boe: item.boe, who: currentUser(), note: remark });
      S.rpReport = { ...S.rpReport, fvSales: fvclose.withoutClosed(fv, new Map([[key, true]])) };
      return json(res, 200, out);
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }
  // Close one e-Way Bill / e-Invoice case from the report (the same Supabase log the tab writes: "dispatched by / reason" for a not-dispatched
  // document, the reason for an invoice that has none). It drops out of this report at once and is closed on the tab and in the 9am mail too.
  if (p === '/gst-close' && req.method === 'POST') {
    const { kind, list, key, remark } = await readBody(req);
    if (S.rpJob?.running) return json(res, 409, { error: 'the report is still being generated — close cases when it has finished' });
    const r = (kind === 'ewb' || kind === 'einv') && S.rpReport?.[kind], isMissing = list === 'missing';
    const item = r && (isMissing ? r.missingList : r.overdueList)?.find((x) => x.key === key);
    if (!item) return json(res, 409, { error: 'that case is not in the report on screen — generate the report again' });
    const why = String(remark || '').trim().slice(0, 500);
    if (!why) return json(res, 400, { error: 'say who it was dispatched by, or why it is closed' });
    try {
      const out = await gst.closeRow(kind, isMissing ? 'missing' : 'docs', { guid: item.guid, doc_no: item.doc_no, voucher_number: item.voucher }, currentUser(), why);
      const rest = (isMissing ? r.missingList : r.overdueList).filter((x) => x.key !== key);
      S.rpReport = { ...S.rpReport, [kind]: isMissing ? { ...r, missingList: rest, missing: Math.max(0, (r.missing || 0) - 1) }
        : { ...r, overdueList: rest, overdue: Math.max(0, (r.overdue || 0) - 1), notClosed: Math.max(0, (r.notClosed || 0) - 1) } };
      return json(res, 200, out);
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
  }
  if (p === '/report') return json(res, 200, S.rpReport ? { ...S.rpReport, attention: ov.attention(S.rpReport), sections: ov.sections(S.rpReport), packingHtml: ov.packingHtml(S.rpReport.packing), rmsHourlyHtml: ov.rmsHourlyHtml(S.rpReport.rmsHourly) } : null);
  // The same report as a PDF: its HTML (lib/overview.mjs) printed by headless Edge/Chrome, like the daily dispatch mail.
  if (p === '/pdf') {
    const R = S.rpReport;
    if (!R) return json(res, 409, { error: 'Generate the report first' });
    const day = gst.istToday();
    const out = await dmail.buildPdf(ov.reportHtml(R), join(HERE, 'data', `generate_report_${day}.pdf`), new Date());
    if (!out) return json(res, 500, { error: 'The PDF could not be made — it needs Microsoft Edge or Google Chrome on this PC.' });
    const buf = await readFile(out);
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="report-${day}.pdf"` });
    return res.end(buf);
  }
  return json(res, 404, { error: 'not found' });
}

// --- Purchase Import (BOE Costing Portal -> import Purchase voucher) ---------------------------------
// Look up a BOE: read from the portal, matched to Tally items, checked against Tally (lib/purchase.mjs).
// Posting is OFF unless PURCHASE_POSTING=on in .env: the foreign-currency amount format sent to Tally is
// unproven until a test voucher has been posted, read back and compared with a hand-entered one.
const postingOn = () => String(process.env.PURCHASE_POSTING || '').toLowerCase() === 'on';
// Tally's import reply, in words: error_list items can be objects, which printed as "[object Object]".
const importErrors = (r) => {
  const list = [...(r?.error_list || []), ...(r?.data?.error_list || [])];
  const txt = list.map((e) => (typeof e === 'string' ? e : e?.error || e?.message || e?.line_error || JSON.stringify(e))).filter(Boolean);
  const res = r?.data?.import_result || r?.import_result;
  if (res && (Number(res.errors) || Number(res.exceptions))) txt.push(`import result ${JSON.stringify(res)}`);
  return txt.join('; ');
};
// Every Purchase Import reply from Tally is kept (data/purchase-import.log), so a refusal can be read later.
const logImport = (what, sent, reply) => {
  try { appendFileSync(join(HERE, 'data', 'purchase-import.log'), `${JSON.stringify({ at: new Date().toISOString(), what, sent, reply })}\n`); } catch { /* best effort */ }
};

const strip = (p) => { const { masters, ...rest } = p; return rest; };

// `want`: the company picked on the screen. Every read and write goes to the company OPEN in Tally (no
// SVCURRENTCOMPANY anywhere in this app), so a pick that is not the open one is refused, not redirected.
// FV only: the sale of this BOE's goods to Headphone Zone (lib/fvsale.mjs) — what the screen previews and the post makes.
// `saleDate` (YYYY-MM-DD) defaults to today. Never throws; whatever stops the sale is in `problems`.
async function piSale(p, saleDate, force = false) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(saleDate || '')) ? saleDate : gst.istToday();
  const done = pu.postedSale(p.code, p.boe.be_no);
  if (done) return { ok: false, done: { number: done.voucher_number, date: done.voucher_date }, problems: [], warnings: [], date };
  const fy = Number(date.slice(5, 7)) >= 4 ? Number(date.slice(0, 4)) : Number(date.slice(0, 4)) - 1;
  const sale = await fvsale.prepareSale(p, { date, fromIso: `${fy}-04-01`, toIso: [date, gst.istToday()].sort().at(-1), force });
  try { await periodGuard(date); } catch (err) { sale.ok = false; sale.problems.push(err.message); }
  const period = lastSeen.period;
  if (period?.from && ymd8(date) < period.from) { sale.ok = false; sale.problems.push(`the sale date ${date} is before the company period starts`); }
  return sale;
}

// FV only: the purchase Headphone Zone books for that sale (lib/hzpurchase.mjs) — what the screen previews, and what the post makes right after the sale.
// Headphone Zone is named in every read and write (it may be open behind Ferrari Video). Read-only here; never throws, whatever stops it is in `problems`.
// With the sale already in Tally (posted from here earlier) the purchase is copied from that voucher, so a purchase that failed can be made alone.
const hzCompanyName = async () => (await loadedCompanies()).find((c) => /headphone zone/i.test(c) && !/ferrari/i.test(c)) || null;
function hzMastersFor(hz) {
  if (!S.piHzMasters || S.piHzMasters.company !== hz || Date.now() - S.piHzMasters.at > 5 * 60e3) S.piHzMasters = { company: hz, at: Date.now() };
  return S.piHzMasters;
}
// The FV sale(s) of this BOE already in Tally, however they were made: the one this app posted, and any sale holding the same items
// and quantities (typed by hand in Tally). Each: { number, date (yyyymmdd), masterId, byApp }.
async function knownSales(p) {
  const s = p.sale, out = [];
  const row = pu.postedSale(p.code, p.boe.be_no);
  if (row?.master_id) out.push({ number: row.voucher_number, date: row.voucher_date, masterId: row.master_id, byApp: true });
  for (const e of s?.existingSales || []) {
    if (out.some((k) => k.number === e.number)) continue;
    const hit = (await salesWithParty(e.date, e.date)).find((v) => v.number === e.number && !v.cancelled);
    if (hit) out.push({ number: hit.number, date: hit.date, masterId: hit.masterId, byApp: false });
  }
  return out;
}
async function piHz(p, hzChoices = {}, saleForce = false) {
  const s = p.sale;
  const out = { ok: false, only: false, skipped: false, problems: [], warnings: [] };
  if (!s) return null;
  try {
    let view, prep0 = null;
    const known = s.done || (s.existingSales?.length && !saleForce) ? await knownSales(p) : [];   // forcing another sale: its purchase is the new sale's
    if (known.length) {
      // The sale is in Tally already: check Headphone Zone for ITS purchase (whoever typed it), else offer to make it from that sale.
      out.only = true;
      const hz0 = await hzCompanyName();
      for (const k of known) {
        const full = await readSaleFull(k.masterId, k.date);
        if (!full) { out.problems.push(`could not read the sale ${k.number} back from Tally to copy it`); continue; }
        const v = hzp.saleViewFromVoucher(full);
        const prep = await hzp.prepareHz(v, { fvCompany: p.company, hzCompany: hz0, masters: hz0 ? hzMastersFor(hz0) : {}, saved: pu.hzItemMap(), choices: hzChoices || {} });
        if (!view || (prep.done && !prep0?.done)) { view = v; prep0 = prep; out.sale = { number: k.number, date: k.date, byApp: k.byApp }; }
        if (prep.done) break;
      }
      if (!view) return out;
    } else if (s.ok && s.sale) {
      view = hzp.saleViewFromComputed({ number: s.number, date: ymd8(s.date), sale: s.sale, template: s.template });
    } else {
      out.skipped = true; out.problems.push('the sale to Headphone Zone cannot be made yet, so neither can its purchase');
      return out;
    }
    const hz = await hzCompanyName();
    const prep = prep0 || await hzp.prepareHz(view, { fvCompany: p.company, hzCompany: hz, masters: hz ? hzMastersFor(hz) : {}, saved: pu.hzItemMap(), choices: hzChoices || {} });
    const t = prep.template;
    return { ...out, ok: prep.ok, company: prep.company, number: view.number, date: view.date, optional: view.optional, problems: prep.problems, warnings: prep.warnings, done: prep.done,
      amount: view.party, taxable: view.taxable, cgst: view.cgst, sgst: view.sgst, tds: view.tds, rounding: view.rounding,
      lines: prep.lines.map((l) => ({ item: l.item, hzItem: l.hzItem, how: l.how, options: l.options, qty: l.qty, rate: l.rate, amount: l.amount })), newItems: prep.newItems,
      template: t ? { party: t.party, purchaseLedger: t.purchaseLedger, cgst: t.cgst, sgst: t.sgst, tds: t.tds, rounding: t.rounding, godown: t.godown, from: t.from } : null };
  } catch (err) {
    out.problems.push(`the purchase in Headphone Zone: ${err.message}`);
    return out;
  }
}

async function piPrepare(beNo, want = '', choices = {}, { saleDate = '', saleForce = false, hzChoices = {} } = {}) {
  const ctx = await ucTallyContext(null);   // ping + open company; the period is checked against the BOE's own dates below
  if (want && want !== ctx.company) {
    throw Object.assign(new Error(`Tally has "${ctx.company}" open, not "${want}". Switch to it in Tally (F3: Select Company), then Fetch again.`), { status: 409 });
  }
  if (!S.piMasters || S.piMasters.company !== ctx.company || Date.now() - S.piMasters.at > 5 * 60e3) S.piMasters = { company: ctx.company, at: Date.now() };
  // prepare() fills piMasters itself (stock items with group/brand, groups, categories); ledgers come back.
  const p = await pu.prepare(beNo, { company: ctx.company, masters: S.piMasters, choices: choices || {} });
  S.piMasters.ledgers = p.masters.ledgers;
  // The voucher is dated the BE date and the duplicate check reads from 30 days before it to 120 days after (never past today):
  // the period must reach that far, not necessarily today. A period ending earlier hides vouchers the check needs to see.
  const be = String(p.boe?.be_date || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(be)) {
    const end = new Date(`${be}T00:00:00Z`); end.setUTCDate(end.getUTCDate() + 120);
    await periodGuard([end.toISOString().slice(0, 10), gst.istToday()].sort()[0]);
  }
  if (p.code === 'FV') { p.sale = await piSale(p, saleDate, saleForce); p.hz = await piHz(p, hzChoices, saleForce); }
  return p;
}

// Books the sale prepared by piSale and reads it back. The purchase is already in Tally by now, so a failure here is
// reported, never rolled back.
async function piPostSale(pr, optional) {
  const s = pr.sale, d8 = ymd8(s.date);
  const voucher = fvsale.buildSaleVoucher({ template: s.template, number: s.number, date: d8, sale: s.sale, optional });
  let response;
  try { response = await importVouchers([voucher]); logImport(`sale BOE ${pr.boe.be_no}`, voucher, response); }
  catch (err) { return { created: false, number: s.number, error: `Tally import failed: ${err.message}` }; }
  const row = (await salesWithParty(d8, d8)).find((v) => v.number === s.number && !v.cancelled);
  if (!row) {
    const errs = importErrors(response);
    return { created: false, number: s.number, error: `${s.number} is not in Tally after the import${errs ? ` — Tally said: ${errs}` : ''}` };
  }
  const back = await readSaleFull(row.masterId, row.date);
  const checks = back ? fvsale.compareSale(voucher, back) : ['could not read the sale back from Tally'];
  if (row.optional !== optional) checks.push(`the sale is ${row.optional ? 'Optional' : 'regular'}, not ${optional ? 'Optional' : 'regular'} as sent`);
  pu.recordSale({ company: pr.code, be_no: pr.boe.be_no, voucher_number: row.number, voucher_date: row.date, master_id: row.masterId, amount: s.sale.party, payload: voucher, checks, optional });
  return { created: true, number: row.number, date: row.date, masterId: row.masterId, amount: s.sale.party, checks, optional: row.optional };
}

// Books the purchase Headphone Zone makes for a sale that is in Tally now (`sale`: its number, date and master id) and reads it back.
// It is built from the sale as Tally holds it, re-checked first. The FV purchase and sale are in by now, so a failure is reported, never rolled back.
async function piPostHz(pr, sale, hzChoices = {}) {
  const full = await readSaleFull(sale.masterId, sale.date);
  if (!full) return { created: false, number: sale.number, error: `could not read the sale ${sale.number} back from Tally to copy it` };
  S.piHzMasters = null;   // fresh masters for a write
  const view = hzp.saleViewFromVoucher(full);
  const hz = await hzCompanyName();
  const prep = await hzp.prepareHz(view, { fvCompany: pr.company, hzCompany: hz, masters: hz ? hzMastersFor(hz) : {}, saved: pu.hzItemMap(), choices: hzChoices || {} });
  if (!prep.ok) return { created: false, number: view.number, error: prep.problems.join('; ') };
  const r = await hzp.postHz(prep, { optional: view.optional, fvCompany: pr.company, log: logImport });
  if (r.created) for (const l of prep.lines) if (l.how === 'picked') pu.saveHzItem(l.item, l.hzItem, 'picked');   // the next sale of it finds its name
  if (r.created) pu.recordHz({ fv_number: view.number, be_no: pr.boe.be_no, voucher_number: r.number, voucher_date: r.date, master_id: r.masterId, amount: view.party, payload: r.voucher, checks: r.checks, optional: r.optional });
  const { voucher, ...rest } = r;
  return rest;
}

async function handlePurchase(url, req, res) {
  const p = url.pathname.slice('/api/pi'.length);
  const q = (k) => url.searchParams.get(k) || '';
  const busy = () => json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });

  if (p === '/config') return json(res, 200, { boeConfigured: pu.boeDb.configured(), postingOn: postingOn() });

  if (p === '/boe') {
    if (tallyBusy()) return busy();
    piBusy = true;
    try { return json(res, 200, strip(await piPrepare(q('no'), q('company'), {}, { saleDate: q('saleDate'), saleForce: q('saleForce') === '1' }))); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  // Pickers: search the stock items / supplier ledgers already read for the last lookup.
  if (p === '/items' || p === '/parties') {
    const list = p === '/items' ? S.piMasters?.items : S.piMasters?.ledgers && [...S.piMasters.ledgers.values()];
    if (!list) return json(res, 409, { error: 'look up a BOE first' });
    const words = q('q').toLowerCase().split(/\s+/).filter(Boolean);
    const hits = [...list].filter((n) => words.every((w) => n.toLowerCase().includes(w))).slice(0, 40);
    return json(res, 200, { results: hits });
  }

  // Which of these names are already stock items (no Tally call: the list read for the last lookup).
  if (p === '/exists' && req.method === 'POST') {
    const b = await readBody(req);
    if (!S.piMasters?.items) return json(res, 409, { error: 'look up a BOE first' });
    const byKey = new Map([...S.piMasters.items].map((n) => [n.replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase(), n]));
    const out = {};
    const loose = (S.piMasters.loose ||= pu.looseIndex(S.piMasters.items));
    for (const n of (b.names || []).map(String)) out[n] = S.piMasters.items.has(n) ? n : byKey.get(n.replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase()) || loose(n) || null;
    return json(res, 200, { names: out });
  }

  // Check the BOE again with the screen's choices (ticks, names, group / brand of new items).
  if (p === '/review' && req.method === 'POST') {
    const b = await readBody(req);
    if (tallyBusy()) return busy();
    piBusy = true;
    try { return json(res, 200, strip(await piPrepare(b.be_no, b.company || '', b.choices, { saleDate: b.saleDate, saleForce: Boolean(b.saleForce), hzChoices: b.hzChoices }))); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  // Remember a pick (item for a supplier + description, or the supplier's ledger), then look up again.
  if (p === '/choose' && req.method === 'POST') {
    const b = await readBody(req);
    if (!S.piMasters) return json(res, 409, { error: 'look up a BOE first' });
    if (b.item) {
      if (!S.piMasters.items?.has(b.item)) return json(res, 400, { error: `"${b.item}" is not a stock item in Tally` });
      pu.saveItemChoice(S.piMasters.company, b.supplier, b.description, b.item, b.who);
    } else if (b.party) {
      if (!S.piMasters.ledgers?.has(String(b.party).toLowerCase())) return json(res, 400, { error: `"${b.party}" is not a supplier ledger in Tally` });
      pu.savePartyChoice(S.piMasters.company, b.supplier, b.party);
    } else return json(res, 400, { error: 'nothing to save' });
    if (tallyBusy()) return busy();
    piBusy = true;
    try { return json(res, 200, strip(await piPrepare(b.be_no, b.company || ''))); }
    catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  // Post one BOE. Re-checked fresh first; the read-back, not the import response, is the proof.
  if (p === '/post' && req.method === 'POST') {
    const b = await readBody(req);
    if (!postingOn()) return json(res, 409, { error: 'Posting is switched off until a test voucher has been checked (PURCHASE_POSTING=on in .env).' });
    if (tallyBusy()) return busy();
    piBusy = true;
    try {
      S.piMasters = null;   // fresh masters for a write
      const prep = (c) => piPrepare(b.be_no, b.expectedCompany || '', c, { saleDate: b.saleDate, saleForce: Boolean(b.saleForce), hzChoices: b.hzChoices });
      let pr = await prep(b.choices);   // refused if Tally's open company is not the one picked
      if (!pr.ready) return json(res, 409, { error: `Not ready: ${pr.problems.join('; ')}` });
      // FV: the sale to Headphone Zone goes in with the purchase (unless unticked), so it must be buildable BEFORE anything is posted.
      const withSale = pr.code === 'FV' && b.sale !== false;
      const saleStops = (s) => `the sale to Headphone Zone cannot be made: ${s?.problems?.join('; ') || (s?.done ? `already booked as ${s.done.number}` : 'no sale')}. Nothing was posted — fix it, or untick "also create the sale".`;
      if (withSale && !pr.sale?.ok) return json(res, 409, { error: saleStops(pr.sale) });
      // ...and the purchase Headphone Zone books for it (unless unticked), also buildable BEFORE anything is posted.
      const withHz = withSale && b.hz !== false;
      const hzStops = (h) => `the purchase in Headphone Zone cannot be made: ${h?.problems?.join('; ') || 'no purchase'}. Nothing was posted — fix it, or untick "also create the purchase in Headphone Zone".`;
      if (withHz && !pr.hz?.ok) return json(res, 409, { error: hzStops(pr.hz) });

      // 1) New stock items first, then confirmed by reading the item list again.
      const created = [];
      let aliases = null;
      if (pr.newItems.length) {
        const toCreate = pr.newItems.map((n) => n.name);
        const aliasWanted = pr.newItems.filter((n) => n.alias).map((n) => ({ name: n.name, alias: n.alias }));
        let mresp;
        try { mresp = await importMasters(pr.newItems.map(pu.buildStockItem)); logImport('stock items', pr.newItems, mresp); }
        catch (err) { return json(res, 502, { error: `Creating stock items failed: ${err.message}` }); }
        S.piMasters = null;
        pr = await prep(b.choices);   // fresh item list: the new ones must now exist
        const stillNew = pr.newItems.map((n) => n.name);
        if (stillNew.length) {
          const errs = importErrors(mresp);
          const altered = Number(mresp?.data?.import_result?.altered) || 0;
          const why = altered ? ` Tally ALTERED ${altered} existing item(s) instead of creating them: a stock item with that name (or an alias of it) already exists — pick that item's own name for the line.` : '';
          return json(res, 502, { error: `stock item(s) not created in Tally: ${stillNew.join(', ')}${errs ? ` — Tally said: ${errs}` : ''}.${why} No voucher was posted.` });
        }
        created.push(...toCreate);
        // An alias goes in as a second step (XML) and is read back: a failure is reported beside the post, it never stops it.
        if (aliasWanted.length) {
          try { aliases = await addStockItemAliases(aliasWanted); logImport('stock item aliases', aliasWanted, aliases); }
          catch (err) { aliases = { items: aliasWanted.map((x) => ({ ...x, stored: false })), stored: 0, missing: aliasWanted, error: err.message }; }
        }
        if (!pr.ready) return json(res, 409, { error: `Items created (${created.join(', ')}), but the BOE is not ready: ${pr.problems.join('; ')}. No voucher was posted.` });
        if (withSale && !pr.sale?.ok) return json(res, 409, { error: `Items created (${created.join(', ')}). ${saleStops(pr.sale)}` });
        if (withHz && !pr.hz?.ok) return json(res, 409, { error: `Items created (${created.join(', ')}). ${hzStops(pr.hz)}` });
      }

      // 2) The voucher — Optional (provisional) unless the screen says otherwise: it then affects neither the
      // books nor stock until someone makes it regular in Tally (Ctrl+L).
      const optional = b.optional !== false;
      const voucher = pu.buildPurchaseVoucher(pr, { optional });
      pr._optional = optional;
      let response;
      try { response = await importVouchers([voucher]); logImport(`voucher BOE ${pr.boe.be_no}`, voucher, response); }
      catch (err) { return json(res, 502, { error: `Tally import failed: ${err.message}` }); }
      const { voucher: back, checks } = await pu.readBack(pr);
      if (!back) {
        const errs = importErrors(response);
        const hint = optional && !errs ? ' It was sent as an Optional voucher — check the Day Book in Tally with optional vouchers shown before posting again.' : '';
        return json(res, 502, { error: `${checks.join('; ')}${errs ? ` — Tally said: ${errs}` : ''}${hint}`, response });
      }
      pu.recordPosted({ company: pr.code, be_no: pr.boe.be_no, voucher_number: back.number, voucher_date: back.date, master_id: back.masterId,
        party: pr.party, amount_fx: pr.totals.invoiceUsd, rate: pr.totals.rate, payload: voucher, checks, test_mode: Boolean(b.testMode), optional });
      // Remember every line's item for this supplier + description, so the next BOE fills itself in.
      for (const l of pr.lines) if (l.tally.length === 1) pu.saveItemChoice(pr.company, pr.boe.supplier_name, l.description, l.tally[0].item, 'posted');
      // 3) FV: the sale of the same goods to Headphone Zone, Optional exactly when the purchase is. Its failure is reported
      // beside the purchase (which stays) and can be retried from the screen (/post-sale).
      let sale = null;
      if (withSale) {
        try { sale = await piPostSale(pr, optional); }
        catch (err) { sale = { created: false, number: pr.sale.number, error: err.message }; }
      }
      // 4) Headphone Zone: the purchase of the same goods, built from the sale as Tally now holds it, Optional exactly when the sale is.
      let hz = null;
      if (withHz) {
        if (!sale?.created) hz = { created: false, skipped: true, number: pr.sale.number, error: 'not made, because the sale was not made' };
        else {
          try { hz = await piPostHz(pr, sale, b.hzChoices); }
          catch (err) { hz = { created: false, number: sale.number, error: err.message }; }
        }
      }
      return json(res, 200, { created: true, voucherNumber: back.number, date: back.date, company: pr.company, checks, itemsCreated: created, aliases, optional: back.optional, sale, hz });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  // FV: the sale alone, for a BOE whose purchase this app posted but whose sale was not made (it failed, or was unticked).
  // Same checks and read-back as with the purchase; Optional exactly when that purchase was.
  if (p === '/post-sale' && req.method === 'POST') {
    const b = await readBody(req);
    if (!postingOn()) return json(res, 409, { error: 'Posting is switched off until a test voucher has been checked (PURCHASE_POSTING=on in .env).' });
    if (tallyBusy()) return busy();
    piBusy = true;
    try {
      S.piMasters = null;
      const pr = await piPrepare(b.be_no, b.expectedCompany || '', b.choices, { saleDate: b.saleDate, saleForce: Boolean(b.saleForce), hzChoices: b.hzChoices });
      if (pr.code !== 'FV') return json(res, 409, { error: 'The sale to Headphone Zone is made in Ferrari Video only.' });
      // The sale's items are the purchase voucher already in Tally (found by its narration / invoice number, however it got there).
      if (pr.sale?.mode !== 'sale-only') return json(res, 409, { error: `The import purchase of BOE ${pr.boe.be_no} is not in Tally — post the purchase (with the sale) instead.` });
      if (!pr.sale.ok) return json(res, 409, { error: `The sale cannot be made: ${pr.sale.problems?.join('; ') || (pr.sale.done ? `already booked as ${pr.sale.done.number}` : 'no sale')}` });
      const sale = await piPostSale(pr, b.optional !== false);
      let hz = null;
      if (sale.created && b.hz !== false) {
        try { hz = await piPostHz(pr, sale, b.hzChoices); } catch (err) { hz = { created: false, number: sale.number, error: err.message }; }
      }
      return json(res, 200, { sale, hz });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  // FV: the purchase in Headphone Zone alone, for a sale this app posted whose purchase there was not made (it failed, or was unticked).
  if (p === '/post-hz' && req.method === 'POST') {
    const b = await readBody(req);
    if (!postingOn()) return json(res, 409, { error: 'Posting is switched off until a test voucher has been checked (PURCHASE_POSTING=on in .env).' });
    if (tallyBusy()) return busy();
    piBusy = true;
    try {
      S.piMasters = null; S.piHzMasters = null;
      const pr = await piPrepare(b.be_no, b.expectedCompany || '', b.choices, { saleDate: b.saleDate, saleForce: Boolean(b.saleForce), hzChoices: b.hzChoices });
      if (pr.code !== 'FV') return json(res, 409, { error: 'The purchase in Headphone Zone follows a sale made in Ferrari Video only.' });
      if (!pr.hz?.only || !pr.hz.sale) return json(res, 409, { error: `There is no sale to Headphone Zone for BOE ${pr.boe.be_no} in Tally yet, so there is nothing to copy — post the purchase (with the sale) instead.` });
      if (!pr.hz.ok) return json(res, 409, { error: `The purchase in Headphone Zone cannot be made: ${pr.hz.problems?.join('; ') || 'no purchase'}` });
      const sale = (await knownSales(pr)).find((k) => k.number === pr.hz.sale.number);
      if (!sale) return json(res, 409, { error: `The sale ${pr.hz.sale.number} could not be found in Tally again` });
      return json(res, 200, { hz: await piPostHz(pr, sale, b.hzChoices) });
    } catch (err) { return json(res, err.status || 502, { error: err.message }); }
    finally { piBusy = false; }
  }

  if (p === '/history') return json(res, 200, { rows: pu.listPosted(q('limit')) });
  return json(res, 404, { error: 'not found' });
}

// --- COD Import (courier COD remittance file -> one Journal per AWB) --------------------------------
// Upload = parse the file, then one job checks every AWB against Tally (journals naming it, the sales
// invoice carrying it). Post = another job: fresh duplicate check, numbered journals, read back in
// batches (lib/cod.mjs). Every Tally reply is kept in data/cod-import.log.
const codSalesCache = new Map();   // yyyymmdd -> { at, vouchers }: days read for the current upload
const codLog = (what, sent, reply) => {
  try { appendFileSync(join(HERE, 'data', 'cod-import.log'), `${JSON.stringify({ at: new Date().toISOString(), what, sent, reply })}\n`); } catch { /* best effort */ }
};

// The checked file is kept on disk, so an app restart (a deploy, or pm2's memory limit) does not lose it: the
// screen keeps showing the list, and posting then says "upload a COD file first" (2026-10-24). Restored only
// if it is under 4 hours old; posting re-checks Tally for journals anyway, and refuses another company.
// One file per person ('local', the open single-PC mode, keeps the original name); restored the first time that
// person's request arrives.
const codReportFile = (user) => join(HERE, 'data', user === 'local' ? 'cod-report.json' : `cod-report-${user}.json`);
const COD_REPORT_MAX_AGE = 4 * 3600e3;
function codSave() {
  if (!S.codReport) return;
  const f = codReportFile(currentUser());
  try { writeFileSync(`${f}.tmp`, JSON.stringify(S.codReport)); renameSync(`${f}.tmp`, f); } catch { /* best effort */ }
}
const codRestored = new Set();
function codRestore(user) {
  if (codRestored.has(user)) return;
  codRestored.add(user);
  try {
    const r = JSON.parse(readFileSync(codReportFile(user), 'utf8'));
    if (r?.rows && Date.now() - Date.parse(r.builtAt) < COD_REPORT_MAX_AGE) S.codReport = r;
  } catch { /* none saved */ }
}

async function codCheck(parsed, fileName) {
  const t0 = Date.now();
  S.codJob = { type: 'check', running: true, message: `Checking ${parsed.rows.length} AWBs from ${fileName} against Tally…`, error: '' };
  try {
    const { company } = await ucTallyContext();
    S.codReport = await cod.check(parsed, { company, fileName, cache: codSalesCache, onProgress: (m) => { S.codJob.message = m; } });
    codSave();
    const c = S.codReport.counts;
    S.codJob = { type: 'check', running: false, error: '', message: `Checked ${c.all} AWBs in ${Math.round((Date.now() - t0) / 1000)} s — ${c.ready} ready to post, ${c.intally} already in Tally, ${c.blocked} blocked.` };
  } catch (err) {
    S.codJob = { type: 'check', running: false, message: '', error: err.message };
  }
}

async function codPost(awbs, optional) {
  S.codJob = { type: 'post', running: true, done: 0, total: awbs.length, message: 'Starting…', error: '' };
  try {
    const { company } = await ucTallyContext();
    if (company !== S.codReport.company) throw new Error(`This file was checked for "${S.codReport.company}" but Tally has "${company}" in front. Bring "${S.codReport.company}" to the front in Tally, then post.`);
    let r;
    try { r = await cod.post(S.codReport, awbs, { optional, log: codLog, onProgress: (p) => Object.assign(S.codJob, p) }); }
    finally { codSave(); }   // rows posted so far are marked done, even if a later batch stopped
    const dated = Object.entries(r.dates).sort().map(([d, n]) => `${n} dated ${d.split('-').reverse().join('-')}`).join(', ');
    const range = r.firstNo ? ` (journals ${r.firstNo}${r.lastNo !== r.firstNo ? `–${r.lastNo}` : ''})` : '';
    S.codJob = { type: 'post', running: false, result: r,
      message: `Posted ${r.posted} journal(s)${range}${dated ? ` — ${dated}` : ''}${optional ? ', as Optional' : ''}.`
        + (r.skipped.length ? ` ${r.skipped.length} skipped (already in Tally or not ready).` : ''),
      error: r.errors.join(' | ') };
  } catch (err) {
    S.codJob = { type: 'post', running: false, message: '', error: err.message };
  }
}

// --- Material In: from the Customer Return Receipt sheet --------------------------------------------------------------
const minTally = { activeCompany, companyPeriod, voucherNumbersOfType, allLedgerNamesByLower, stockItemUnits, importVouchers, importMasters, existingLedgers };

async function startMaterialInBuild(from, to) {
  S.minJob = { type: 'build', running: true, done: 0, total: 0, message: 'Reading the Customer Return Receipt sheet and Tally…', error: '' };
  try {
    S.minReport = await receipts.buildReceiptReport({ from, to }, minTally, { alias: (name) => store.getAlias(name) });
    S.minJob = { type: 'build', running: false, message: `Built in ${(S.minReport.tookMs / 1000).toFixed(1)}s`, error: '' };
  } catch (err) {
    S.minJob = { type: 'build', running: false, message: '', error: err.message };
  }
}

async function startMaterialInCreate(wcids) {
  const wanted = new Set(wcids.map((w) => String(w).toLowerCase()));
  const rows = S.minReport.rows.filter((r) => wanted.has(r.wcid.toLowerCase()) && r.status === 'ready');
  S.minJob = { type: 'create', running: true, done: 0, total: rows.length, message: 'Creating Material In vouchers…', error: '' };
  try {
    const result = await receipts.createMaterialIns(rows, {
      report: S.minReport, tally: minTally,
      onProgress: ({ done, total }) => { S.minJob.done = done; S.minJob.total = total; },
    });
    const created = new Set(result.results.filter((r) => r.created).map((r) => r.wcid.toLowerCase()));
    for (const row of S.minReport.rows) if (created.has(row.wcid.toLowerCase())) { row.status = 'done'; row.reason = ''; }
    for (const r of result.results) if (!r.created) { const row = S.minReport.rows.find((x) => x.wcid === r.wcid); if (row) row.reason = r.error; }
    S.minReport.counts = { ready: 0, done: 0, blocked: 0, review: 0 };
    for (const r of S.minReport.rows) S.minReport.counts[r.status]++;
    S.minJob = { type: 'create', running: false, done: S.minJob.done, total: S.minJob.total, message: `Created ${result.created}, failed ${result.failed}`, error: '', result };
  } catch (err) {
    S.minJob = { type: 'create', running: false, message: '', error: err.message };
  }
}

async function handleMaterialIn(url, req, res) {
  const p = url.pathname.slice('/api/min'.length);
  const busy = () => json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
  if (p === '/build' && req.method === 'POST') {
    if (tallyBusy()) return busy();
    const { from, to } = await readBody(req);
    if (!/^\d{8}$/.test(from || '') || !/^\d{8}$/.test(to || '') || from > to) return json(res, 400, { error: 'pick a from and to date' });
    if (!(await ping())) return json(res, 503, { error: 'Tally is not running' });
    startMaterialInBuild(from, to);
    return json(res, 202, { started: true });
  }
  if (p === '/job') return json(res, 200, { job: S.minJob, user: currentUser(), openCompany: lastSeen.openCompany });
  if (p === '/rows') {
    const r = S.minReport;
    if (!r) return json(res, 200, { rows: [], total: 0 });
    const status = url.searchParams.get('status') || '', q = (url.searchParams.get('q') || '').toLowerCase();
    let rows = r.rows;
    if (status) rows = rows.filter((x) => x.status === status);
    if (q) rows = rows.filter((x) => [x.wcid, x.customer, x.email, x.sheetItem, x.stockItem, x.orderNo].some((v) => v && String(v).toLowerCase().includes(q)));
    return json(res, 200, { total: rows.length, rows: rows.slice(0, 5000), builtAt: r.builtAt, company: r.company, range: r.range, counts: r.counts, totals: r.totals });
  }
  if (p === '/create' && req.method === 'POST') {
    if (tallyBusy()) return busy();
    if (!S.minReport) return json(res, 409, { error: 'fetch the list first' });
    const { wcids } = await readBody(req);
    if (!Array.isArray(wcids) || !wcids.length) return json(res, 400, { error: 'no rows selected' });
    if (!/headphone zone/i.test(S.minReport.company || '')) return json(res, 409, { error: 'Material In is for Headphone Zone: fetch the list again with Headphone Zone open' });
    startMaterialInCreate(wcids);
    return json(res, 202, { started: true, count: wcids.length });
  }
  return json(res, 404, { error: 'not found' });
}

async function handleCod(url, req, res) {
  const p = url.pathname.slice('/api/cod'.length);
  const busy = () => json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });

  if (p === '/upload' && req.method === 'POST') {
    const b = await readBody(req);
    if (tallyBusy()) return busy();
    let parsed;
    try { parsed = await cod.parseFile(Buffer.from(String(b.data || ''), 'base64'), String(b.name || ''), { postingDate: String(b.postingDate || '') }); }
    catch (err) { return json(res, err.status || 400, { error: err.message }); }
    // Every upload reads Tally fresh: an invoice corrected in Tally a minute ago (e.g. a COD charge
    // added so the amount matches the file) must not be checked against the copy read before.
    codSalesCache.clear();
    codCheck(parsed, String(b.name || 'file'));
    return json(res, 202, { started: true, courier: parsed.label, rows: parsed.rows.length });
  }
  if (p === '/rows') return json(res, 200, S.codReport || { rows: [] });
  if (p === '/post' && req.method === 'POST') {
    const b = await readBody(req);
    if (!S.codReport) return json(res, 409, { error: 'upload a COD file first' });
    if (tallyBusy()) return busy();
    const awbs = (Array.isArray(b.awbs) ? b.awbs : []).map(String);
    if (!awbs.length) return json(res, 400, { error: 'nothing selected' });
    codPost(awbs, Boolean(b.optional));
    return json(res, 202, { started: true, count: awbs.length });
  }
  if (p === '/history') return json(res, 200, { rows: cod.listPosted(url.searchParams.get('limit')) });
  return json(res, 404, { error: 'not found' });
}

// --- Payment Gateway: a Razorpay / Cashfree settlement report matched with the Shopify orders (API) ----------
// No Tally job: the report is read from the upload and Shopify, so this never takes the Tally busy flag.
// Which rows are already booked in Tally. Never fails the report: a Tally that is off or busy leaves the rows unchecked
// and says why, and "Check Tally" repeats it.
// What the gateway module needs of a report: the commission days (with their Tally state once checked).
const pgParsed = (R) => ({ commission: R.commission, commissionDate: R.commissionDate, commissions: R.commissions });
async function pgTally(R) {
  if (tallyBusy()) { R.tally = { error: 'Tally is busy with another job — press "Check Tally" in a moment.' }; return; }
  pgBusy = true;
  try {
    R.company = await activeCompany().catch(() => null);
    // Settlements dated before the open company starts cannot be in it: say so instead of calling every row "not yet".
    const period = await companyPeriod().catch(() => null);
    const first = R.rows.map((r) => r.date).filter(Boolean).sort()[0];
    if (period?.from && first && first.replace(/-/g, '') < period.from) {
      const d = `${period.from.slice(6, 8)}-${period.from.slice(4, 6)}-${period.from.slice(0, 4)}`;
      R.rows = R.rows.map(({ tally, ...r }) => r);
      R.tally = { error: `The report starts on ${first}, before the open Tally company begins (${d}). Open the company of that year in Tally and press "Check Tally".` };
      return;
    }
    const t = await gw.tallyCheck(R.gateway, pgParsed(R), R.rows, { journalsInRange },
      { onProgress: (m) => { if (S.pgJob?.running) S.pgJob.message = m; } });
    R.rows = t.rows; R.tally = t.info;
    if (t.info.commission) R.commissions = t.info.commission.items;
  } catch (err) {
    R.rows = R.rows.map(({ tally, ...r }) => r);
    R.tally = { error: `Tally could not be read: ${err.message}` };
  } finally { pgBusy = false; }
}

// Sales invoices / payment journals of the open company's year so far, for the New Ref / Agst Ref choice (lib/billref.mjs).
async function billScan(kind, onProgress, dates = null) {
  const p = await companyPeriod();
  if (!p?.from) throw new Error('the open company period could not be read');
  const today = p.currentDate || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const to = p.to && p.to < today ? p.to : today;
  if (!dates?.length) return billsInRange(kind, p.from, to, { onProgress });
  // Only the days around `dates` (a gateway file's order dates): the whole year is ~9 minutes of invoices.
  const rows = [];
  for (const [a, b] of scanWindows(dates)) {
    const from = a < p.from ? p.from : a, end = b > to ? to : b;
    if (from <= end) rows.push(...await billsInRange(kind, from, end, { onProgress }));
  }
  return rows;
}

const pgLog = (what, sent, reply) => {
  try { appendFileSync(join(HERE, 'data', 'gateway-import.log'), JSON.stringify({ at: new Date().toISOString(), what, sent, reply }) + '\n'); } catch { /* best effort */ }
};

// Post the matched rows Tally does not have yet. Holds the Tally-busy flag for the whole run; the rows are checked again
// first (nothing is posted twice) and every batch is read back from Tally before the next one is sent.
async function pgPost(optional, only, commission, review = false, suspense = false) {
  const R = S.pgReport;
  S.pgJob = { running: true, message: 'Starting…', error: '' };
  pgBusy = true;
  let outcome;
  try {
    const { company } = await ucTallyContext();
    if (R.company && company !== R.company) throw new Error('This report was checked for "' + R.company + '" but Tally has "' + company + '" in front. Bring "' + R.company + '" to the front in Tally, then post.');
    const deps = { journalsInRange, ledgersBillWise, existingLedgers, allLedgerNamesByLower, importVouchers,
      yearMaxJournal: cod.yearMaxJournal, journalNumbersTaken: cod.journalNumbersTaken, forgetJournalMax: cod.forgetJournalMax,
      invoiceBills: async (progress, opts) => indexInvoices(await billScan('Sales', progress, opts?.dates)),
      createLedgers: (specs) => importMasters(specs.map((x) => ucsales.buildCustomerLedger(x))) };
    outcome = await gw.postJournals(R.gateway, R, deps, { optional, company, only, commission, review, suspense, log: pgLog, onProgress: (p) => Object.assign(S.pgJob, p) });
  } catch (err) {
    pgBusy = false;
    S.pgJob = { running: false, message: '', error: err.message };
    return;
  }
  pgBusy = false;
  S.pgJob.message = 'Reading Tally again…';
  await pgTally(R);
  R.files = await gw.buildFiles(R.gateway, pgParsed(R), R.rows).catch(() => R.files);
  const o = outcome;
  // Only what is wrong, and only a few lines of it: the screen shows the first 5 and a count; the whole list goes to a file.
  let errText = '';
  if (o.errors.length) {
    try { appendFileSync(join(HERE, 'data', 'gateway-errors.log'), '== ' + new Date().toISOString() + ' (' + o.errors.length + ')\n' + o.errors.join('\n') + '\n'); } catch { /* best effort */ }
    errText = o.errors.slice(0, 5).join(' | ') + (o.errors.length > 5 ? ' | …and ' + (o.errors.length - 5) + ' more (all of them in data/gateway-errors.log)' : '');
  }
  S.pgJob = { running: false, error: errText,
    message: 'Posted ' + o.posted + ' journal(s)' + (o.firstNo ? ' (' + o.firstNo + (o.lastNo !== o.firstNo ? '–' + o.lastNo : '') + ')' : '') + (optional ? ', as Optional' : '')
      + (o.commissions ? ', and ' + o.commissions + ' commission journal' + (o.commissions === 1 ? '' : 's') : '')
      + (o.suspense?.posted ? ', and ' + o.suspense.posted + ' Suspense journal' + (o.suspense.posted === 1 ? '' : 's') + ' for the shortfall' : '') + '.'
      + (o.suspense?.skipped?.length ? ' ' + o.suspense.skipped.length + ' shortfall(s) NOT booked to Suspense (' + o.suspense.skipped.slice(0, 2).map((x) => x.ref + ' ₹' + x.amount + ': ' + x.reason).join('; ') + (o.suspense.skipped.length > 2 ? '…' : '') + ').' : '')
      + (o.refused?.length ? ' ' + o.refused.length + ' REFUSED by Tally (the others were posted): ' + o.refused.slice(0, 3).map((x) => x.ref + ' ₹' + x.amount).join(', ') + (o.refused.length > 3 ? '…' : '') + '.' : '')
      + (o.ledgersCreated ? ' ' + o.ledgersCreated + ' customer ledger(s) created in Tally.' : '')
      + (o.alreadyThere ? ' ' + o.alreadyThere + ' were already in Tally.' : '')
      + (o.notPostable ? ' ' + o.notPostable + ' not posted (to review or not found).' : '')
      + (o.blocked.length ? ' ' + o.blocked.length + ' blocked: ' + o.blocked.slice(0, 3).map((b) => b.ref + ' — ' + b.reason).join('; ') + (o.blocked.length > 3 ? '…' : '') : '') };
}

async function pgRun(gateway, parsed, fileName) {
  const label = gw.GATEWAYS[gateway].label;
  S.pgJob = { running: true, message: `Read ${parsed.rows.length} ${label} rows from ${fileName}…`, error: '' };
  try {
    const { rows, orders, range, older } = await gw.reconcile(gateway, parsed, shopify, { onProgress: (m) => { S.pgJob.message = m; } });
    const R = S.pgReport = { gateway, label, fileName, builtAt: new Date().toISOString(), range, orders, older,
      summary: gw.summarise(parsed, rows), rows, files: null, commission: parsed.commission, commissionDate: parsed.commissionDate, commissions: parsed.commissions, tally: null };
    S.pgJob.message = 'Checking Tally…';
    await pgTally(R);
    R.files = await gw.buildFiles(gateway, parsed, R.rows);
    const s = R.summary, t = R.tally;
    S.pgJob = { running: false, error: '', message: `${s.total} ${label} rows, ${orders} Shopify orders looked up (only the ones named in the file): ${s.matched} matched, ${s.review} to review, ${s.unmatched} not found.`
      + (t?.error ? ` Tally was not checked: ${t.error}` : ` In Tally already: ${t.booked} of ${s.total}, ${t.missing} not yet.`) };
  } catch (err) {
    S.pgJob = { running: false, message: '', error: err.message };
  }
}

async function handlePg(url, req, res) {
  const p = url.pathname.slice('/api/pg'.length);
  if (p === '/status') return json(res, 200, { configured: shopify.configured(), store: shopify.storeHost() || null, job: S.pgJob,
    report: S.pgReport ? { gateway: S.pgReport.gateway, fileName: S.pgReport.fileName, builtAt: S.pgReport.builtAt, checkedAt: S.pgReport.tally?.checkedAt || null } : null });
  if (p === '/post' && req.method === 'POST') {
    const b = await readBody(req);
    const R = S.pgReport;
    if (!R) return json(res, 409, { error: 'Match a report first' });
    if (S.pgJob?.running) return json(res, 409, { error: 'A job is running — wait a moment' });
    if (!R.tally || R.tally.error) return json(res, 409, { error: 'Tally has not been checked for this report — press Check Tally first' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    const only = new Set((Array.isArray(b.ids) ? b.ids : []).map(Number));
    const commission = Boolean(b.commission) && R.tally.commission?.state === 'missing';
    const review = Boolean(b.includeReview);   // rows marked "review" may be posted when ticked
    const n = R.rows.filter((r) => only.has(r.id) && (r.status === 'matched' || (review && r.status === 'review')) && r.tally?.state === 'missing').length;
    if (!n && !commission) return json(res, 409, { error: 'Nothing to post: tick the rows to post (matched rows that are not in Tally yet' + (review ? '' : ', or allow the rows marked review') + ')' });
    pgPost(Boolean(b.optional), only, commission, review, Boolean(b.suspense));
    return json(res, 202, { started: true, count: n });
  }
  if (p === '/check' && req.method === 'POST') {   // read Tally again for the report on screen (after posting, or when it was busy)
    const R = S.pgReport;
    if (!R) return json(res, 409, { error: 'Match a report first' });
    if (S.pgJob?.running) return json(res, 409, { error: 'A report is being matched — wait a moment' });
    if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
    S.pgJob = { running: true, message: 'Checking Tally…', error: '' };
    (async () => {
      await pgTally(R);
      const t = R.tally;
      R.files = await gw.buildFiles(R.gateway, pgParsed(R), R.rows).catch(() => R.files);
      S.pgJob = { running: false, error: t?.error || '', message: t?.error ? '' : `In Tally already: ${t.booked} of ${R.rows.length}, ${t.missing} not yet.` };
    })();
    return json(res, 202, { started: true });
  }
  if (p === '/run' && req.method === 'POST') {
    const b = await readBody(req, 210e6);   // the screen allows 150 MB (200 MB as base64); Razorpay 1 Oct–9 Dec 2026 as CSV was 68.7 MB
    if (S.pgJob?.running) return json(res, 409, { error: 'A report is already being matched — wait a moment' });
    if (!shopify.configured()) return json(res, 409, { error: 'Shopify is not connected: SHOPIFY_STORE and SHOPIFY_ADMIN_TOKEN go in the .env file of this app, then restart it.' });
    let parsed;
    // Reading a big report takes a while: the screen polls /status meanwhile, so say what is happening instead of nothing.
    S.pgJob = { running: true, message: `Reading the ${String(b.name || 'report')} file on the server (a big file takes a few minutes)…`, error: '' };
    try { parsed = await gw.parseFile(String(b.gateway || ''), Buffer.from(String(b.data || ''), 'base64'), String(b.name || '')); }
    catch (err) { S.pgJob = { running: false, message: '', error: '' }; return json(res, err.status || 400, { error: err.message }); }
    if (!parsed.rows.length) { S.pgJob = { running: false, message: '', error: '' }; return json(res, 400, { error: 'The report has no payment or refund rows.' }); }
    pgRun(String(b.gateway), parsed, String(b.name || 'file'));
    return json(res, 202, { started: true, rows: parsed.rows.length, entities: parsed.entities });
  }
  if (p === '/rows') { const r = S.pgReport; return json(res, 200, r ? { ...r, files: undefined } : { rows: [] }); }
  if (p === '/download') {
    const f = url.searchParams.get('file');
    const R = S.pgReport;
    let buf = R?.files?.[f];
    if (!buf) return json(res, 404, { error: 'run a report first' });
    // "Only what is not in Tally yet": the journal and tax files again, without the rows the Tally check found booked.
    if (url.searchParams.get('skipBooked') === '1' && R.tally && !R.tally.error && (f === 'journal' || f === 'tax'))
      buf = (await gw.buildFiles(R.gateway, pgParsed(R), R.rows, { skipBooked: true }))[f];
    const name = (url.searchParams.get('name') || `${f}_${S.pgReport.gateway}`).replace(/[^\w .()-]/g, '_').replace(/\.xlsx$/i, '');
    res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"` });
    return res.end(buf);
  }
  return json(res, 404, { error: 'not found' });
}

// Lists nobody has touched for 3 hours are dropped (memory), unless a job of theirs is still running.
setInterval(() => { const f = pruneIdle(3 * 3600e3, jobRunning); if (f.length) console.log(`Freed idle lists of: ${f.join(', ')}`); }, 10 * 60e3).unref();

// Where the app listens. Always the single person 'local' — no accounts, no login.
const HOST = process.env.HPZ_HOST || '127.0.0.1';
const onNetwork = !['127.0.0.1', 'localhost', '::1'].includes(HOST);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    return await runAs('local', () => { codRestore('local'); return handle(req, res, url); });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

// "Download PDF" beside every "Download Excel": the very same request with &pdf=1 — the Excel is built as usual, then printed as a PDF
// (landscape tables, one page-run per sheet). `handle` runs against a capture object instead of the real response.
async function asPdf(req, res, url) {
  url.searchParams.delete('pdf'); req.url = url.pathname + url.search;
  const cap = { statusCode: 200, headers: {}, chunks: [], headersSent: false,
    writeHead(c, h) { this.statusCode = c; Object.assign(this.headers, h || {}); return this; }, setHeader(k, v) { this.headers[k] = v; },
    write(c) { this.chunks.push(Buffer.from(c)); return true; }, end(c) { if (c) this.chunks.push(Buffer.from(c)); }, on() {}, once() {} };
  await handle(req, cap, url);
  const body = Buffer.concat(cap.chunks);
  const hv = (n) => String(Object.entries(cap.headers).find(([k]) => k.toLowerCase() === n)?.[1] || '');
  if (cap.statusCode !== 200 || !/spreadsheetml/.test(hv('content-type'))) { res.writeHead(cap.statusCode, cap.headers); return res.end(body); }
  const base = (/filename="?([^";]+?)\.xlsx/i.exec(hv('content-disposition')) || [])[1] || 'report';
  const out = join(HERE, 'data', `table_${Date.now()}.pdf`);
  const pdf = await dmail.buildPdf(await xlsxToPdfHtml(body, { title: base.replace(/[-_]+/g, ' ') }), out, new Date());
  if (!pdf) return json(res, 500, { error: 'The PDF could not be made (no Edge/Chrome found on this PC) — use Download Excel.' });
  const buf = await readFile(pdf);
  try { unlinkSync(pdf); } catch { /* left for the next clean-up */ }
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${base}.pdf"` });
  return res.end(buf);
}

// Every request: a read / Fetch of a Headphone Zone tab runs with Headphone Zone named in each Tally read, so Ferrari Video being in front
// can never make its books look like HPZ's ("invoice not in Tally" for a voucher that is in Tally, 2026-11-30). Posting requests are not.
let lastActivity = Date.now();   // the last request from a person (the page's own state polling does not count)
async function handle(req, res, url) {
  if (url.pathname !== '/api/state') lastActivity = Date.now();
  if (PIN_REQUESTS.has(`${req.method} ${url.pathname}`)) {
    const { name, error } = await hzPin();
    if (error) return json(res, 409, { error });
    if (name) return withCompany(name, () => handleRequest(req, res, url));
  }
  return handleRequest(req, res, url);
}

async function handleRequest(req, res, url) {
  try {
    if (url.searchParams.get('pdf') === '1' && /^\/api\/(excel|cn\/excel|gst\/excel|mi\/excel|xlsx)$/.test(url.pathname)) return await asPdf(req, res, url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = await readFile(join(HERE, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (url.pathname === '/api/state') {
      // The open company is re-read on every poll, never taken from the cached
      // report: closing a company in Tally must not leave a stale name on screen
      // next to a Create button.
      // While a job runs, this endpoint touches Tally not at all and answers
      // from the last known values. Polling the gateway during a build is
      // exactly the overlap that wedges it.
      let tallyUp = lastSeen.tallyUp, openCompany = lastSeen.openCompany, companies = lastSeen.companies, period = lastSeen.period;
      if (!tallyBusy()) {
        tallyUp = await ping();
        openCompany = null; companies = []; period = null;
        if (tallyUp) {
          try {
            openCompany = await activeCompany();
            companies = await loadedCompanies();
            if (openCompany) period = await companyPeriod();
          } catch { /* report it as unknown rather than failing the poll */ }
        }
        lastSeen = { tallyUp, openCompany, companies, period };
      }
      return json(res, 200, {
        user: currentUser(),
        busyBy: jobOwner(jobRunning),   // the person whose job is holding Tally, if any
        tallyUp,
        openCompany,
        companies,
        period,   // the open company's current period (Alt+F2), { from, to } as yyyymmdd
        today: gst.istToday(),
        job: S.job,
        sjBusy,
        cnJob: S.cnJob,
        cnReport: S.cnReport && { builtAt: S.cnReport.builtAt, from: S.cnReport.from, to: S.cnReport.to, company: S.cnReport.company, counts: S.cnReport.counts, totals: S.cnReport.totals, truncated: S.cnReport.truncated },
        ucJob: S.ucJob,
        ucReport: S.ucReport && { builtAt: S.ucReport.builtAt, from: S.ucReport.from, to: S.ucReport.to, company: S.ucReport.company, office: S.ucReport.office, rowCount: S.ucReport.rowCount, counts: S.ucReport.counts, totals: S.ucReport.totals },
        gstJob: S.gstJob,
        gstReport: { ewb: gstSummary(S.gstReport.ewb), einv: gstSummary(S.gstReport.einv) },
        gstUsage: gst.gspUsage(),
        selfUpdate: selfUpdate.status(),
        gstAuto,
        reportMail: reportMail.status(),
        dispatchMail: { enabled: dm.enabled, time: dm.time, doneDate: dm.doneDate, lastSent: dm.lastSent, error: dm.error, attempts: dm.attempts },
        rpJob: S.rpJob,
        rpReport: S.rpReport && { builtAt: S.rpReport.builtAt, company: S.rpReport.company, from: S.rpReport.from, to: S.rpReport.to, partial: S.rpReport.partial },
        miJob: S.miJob,
        miReport: S.miReport && { builtAt: S.miReport.builtAt, from: S.miReport.from, to: S.miReport.to, company: S.miReport.company,
          type: S.miReport.type, series: S.miReport.series, counts: S.miReport.counts },
        codJob: S.codJob,
        codReport: S.codReport && { builtAt: S.codReport.builtAt, company: S.codReport.company, fileName: S.codReport.fileName, counts: S.codReport.counts },
        report: S.report && {
          builtAt: S.report.builtAt, company: S.report.company, book: S.report.book, range: S.report.range,
          counts: S.report.counts, totals: S.report.totals, replacementNote: [S.report.sourceNote, S.report.replacementNote, S.report.dateNote].filter(Boolean).join(' · '),
        },
      });
    }

    if (url.pathname === '/api/build' && req.method === 'POST') {
      if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
      const { book = 'live', from, to } = await readBody(req);
      if (!from || !to) return json(res, 400, { error: 'pick a from and to date' });
      startBuild(book, from, to);
      return json(res, 202, { started: true });
    }

    if (url.pathname === '/api/rows') {
      if (!S.report) return json(res, 200, { rows: [], total: 0 });
      const status = url.searchParams.get('status') || '';
      const q = (url.searchParams.get('q') || '').toLowerCase();
      // Cap raised from 2000: this slices an array already built in memory (no Tally round-trip), and
      // the old cap silently broke "select all" on a report with more than 1000-2000 ready rows — the
      // header checkbox only ever saw whatever page the browser had loaded (bug, 2026-10-16).
      const limit = Math.min(Number(url.searchParams.get('limit') || 200), 100000);
      const offset = Number(url.searchParams.get('offset') || 0);
      let rows = S.report.rows;
      if (status) rows = rows.filter((r) => r.status === status);
      if (q) {
        rows = rows.filter((r) => [r.wcid, r.customer, r.sheetEmail, r.mi?.stockItem, r.mi?.party]
          .some((v) => v && String(v).toLowerCase().includes(q)));
      }
      return json(res, 200, { total: rows.length, rows: rows.slice(offset, offset + limit) });
    }

    if (url.pathname === '/api/create' && req.method === 'POST') {
      if (tallyBusy()) return json(res, 409, { error: 'Tally is busy with another job — try again in a moment' });
      const { wcids } = await readBody(req);
      if (!Array.isArray(wcids) || !wcids.length) return json(res, 400, { error: 'no rows selected' });
      startCreate(wcids);
      return json(res, 202, { started: true, count: wcids.length });
    }

    if (url.pathname === '/api/excel') {
      if (!S.report) return json(res, 409, { error: 'build the report first' });
      // With ?status= / ?q= (what the tab has selected) only those rows go in the workbook / PDF.
      const sp = url.searchParams, view = sp.has('status') || sp.has('q') ? moView(S.report.rows, { status: sp.get('status') || '', q: sp.get('q') || '' }) : null;
      const buffer = await reportToXlsx(view ? { ...S.report, rows: view.rows, viewNote: view.note } : S.report);
      const stamp = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="material-out-${S.report.book}-${stamp}.xlsx"`,
      });
      return res.end(Buffer.from(buffer));
    }

    // Any table on screen as an Excel file (Stock Journal, Unicommerce Sales, Purchase Import, COD Import, Payment Gateway).
    if (url.pathname === '/api/xlsx' && req.method === 'POST') {
      const { name, sheets } = await readBody(req, 40e6);
      if (!Array.isArray(sheets) || !sheets.length || sheets.length > 10
        || sheets.some((s) => !s || !Array.isArray(s.columns) || !Array.isArray(s.rows))) return json(res, 400, { error: 'nothing to put in the workbook' });
      if (sheets.reduce((n, s) => n + s.rows.length, 0) > 300000) return json(res, 400, { error: 'too many rows for one Excel file — narrow the list first' });
      const buffer = await tableToXlsx({ sheets });
      const file = String(name || 'export').replace(/[^\w .()-]/g, '_').slice(0, 80);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${file}.xlsx"`,
      });
      return res.end(Buffer.from(buffer));
    }

    if (url.pathname.startsWith('/api/sj/')) return await handleStockJournal(url, req, res);
    if (url.pathname.startsWith('/api/cn/')) return await handleCreditNote(url, req, res);
    if (url.pathname.startsWith('/api/uc/')) return await handleUcSales(url, req, res);
    if (url.pathname.startsWith('/api/gst/')) return await handleGst(url, req, res);
    if (url.pathname.startsWith('/api/mi/')) return await handleMissing(url, req, res);
    if (url.pathname.startsWith('/api/min/')) return await handleMaterialIn(url, req, res);
    if (url.pathname.startsWith('/api/rp/')) return await handleReport(url, req, res);
    if (url.pathname.startsWith('/api/pi/')) return await handlePurchase(url, req, res);
    if (url.pathname.startsWith('/api/cod/')) return await handleCod(url, req, res);
    if (url.pathname.startsWith('/api/pg/')) return await handlePg(url, req, res);

    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
}

// The Generate Report PDF, mailed once a day as soon as Headphone Zone AND Ferrari Video are both open in Tally (lib/reportmail.mjs; off unless
// REPORT_MAIL=on). Runs outside any request, so it works in the 'system' slot and never replaces a report a person is looking at.
const reportMail = createReportMail({
  stateFile: join(HERE, 'data', 'report-mail.json'),
  today: gst.istToday,
  isBusy: () => tallyBusy() || anyUser((s) => s.rpJob?.running),
  readCompanies: async () => ((await ping()) ? loadedCompanies() : null),
  build: async (companies) => {
    lastSeen = { ...lastSeen, tallyUp: true, companies };   // the report finds Ferrari Video here; with no page open nobody else refreshes it
    S.pgReport = allSlots().map((s) => s.pgReport).filter((g) => g?.builtAt).sort((a, b) => String(a.builtAt).localeCompare(String(b.builtAt))).at(-1) || null;
    S.rpReport = null; S.rpJob = null;
    try { await rpBuild(); }
    catch (err) { rpBusy = false; S.rpJob = { running: false, done: 0, total: 10, message: '', error: err.message }; throw err; }
    if (S.rpJob?.error || !S.rpReport) throw new Error(S.rpJob?.error || 'the report was not built');
    return S.rpReport;
  },
  attentionOf: ov.attention,
  makePdf: async (R, day) => {
    const out = join(HERE, 'data', `report_mail_${day}.pdf`);
    try { unlinkSync(out); } catch { /* none yet: an older try's file must never be mailed as this one */ }
    return dmail.buildPdf(ov.reportHtml(R), out, new Date());
  },
  send: ({ to, subject, text, pdfPath, day }) => dmail.sendPlain({ to, subject, text, pdfPath, filename: `report-${day}.pdf` }),
  sendFailure: ({ to, day, reason }) => dmail.sendPlain({ to, subject: `HPZ Tally Report - ${day} - NOT SENT`,
    text: `Hi,\n\nThe report for ${day} could not be made or sent: ${reason}\n\nThe app keeps trying every 30 minutes. Please check Tally and the app on the server PC.\n` }),
  log: (m) => console.log(m),
});
setInterval(() => { reportMail.tick().catch((e) => console.log(`Report mail: ${e.message}`)); }, 60e3);

// Updates itself from GitHub's main branch (lib/selfupdate.mjs) — only when no job runs and nobody has used the app for a few minutes
// (a restart empties the lists held in memory). SELF_UPDATE=off in .env switches it off.
const IDLE_MS = Math.max(1, Number(process.env.SELF_UPDATE_IDLE_MIN) || 3) * 60e3;
const selfUpdate = startSelfUpdate({ isIdle: () => !tallyBusy() && !anyUser((s) => s.rpJob?.running) && !reportMail.status().running && Date.now() - lastActivity > IDLE_MS, log: (m) => console.log(m) });

server.listen(PORT, HOST, () => {
  console.log(`HPZ Tally app (Material Out + Stock Journal + Credit Note)  ->  http://${onNetwork ? HOST : 'localhost'}:${PORT}`);
  console.log(rms.configured() ? 'RMS link configured.' : 'RMS link NOT configured — set RMS_API_URL and RMS_AGENT_SECRET in .env.');
  console.log('Reads and writes whichever company is open in Tally.');
});
