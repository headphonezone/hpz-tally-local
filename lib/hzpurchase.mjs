// Headphone Zone's side of a sale Ferrari Video makes to it: the same goods, quantities, rates and tax booked as a Purchase in Headphone Zone.
//
// Read off HPZ's own books, 2026-12-09 (186 purchases from "Ferrari Video - Chennai"; the last 25 compared one by one with FV's sales, 23 identical to
// the paisa, the other two differ only in a hand-typed item name):
//   Purchase, Item Invoice, no class; date = the FV sale's date; reference = the FV sale's number (FVC/26-27/0203), bill New Ref = the same;
//   Cr party "Ferrari Video - Chennai" (the FV party total); Dr each item at FV's rate, godown "Chennai Wh -Good", batch "Primary Batch",
//   allocated to "Purchase GST"; Dr "Input CGST @9%" / "Input SGST@9%" (= FV's Output CGST / SGST); Cr "TDS on Purchase" (= FV's Tds Receivable on Sale);
//   "Round Off" (= FV's Rounding Off, opposite side). Every amount is FV's amount with the sign turned round. Narration empty, number automatic.
//
// So the voucher is built from the FV sale (the figures posted or about to be), and the ledger names, godown, batch and the party / buyer blocks
// are copied from HPZ's latest purchases from FV — never typed in here.
//
// Written to the Headphone Zone company by NAME while Ferrari Video is in front (lib/tally.mjs importDesc / importHeaders / importStatic: Tally ignored
// the name given in requestdesc alone and imported into the company in front — refused, as FV has no "Ferrari Video - Chennai" ledger — and took it
// from the HTTP header + the body's static_variables, proven 2026-12-09 with a test purchase, read back and deleted); every read names it too.
//
// Item names: HPZ and FV keep their own stock lists, and HPZ often books a product under its own name (35 of the 185 purchases of 2026-27 differ from FV's
// sale in at least one item name: "KZ - Vader - Pro - Tuning Edition" is "KZ - Vader - Pro - 3 - Tuning Edition" there). So an FV item is resolved
// in this order: the same name in HPZ; an alias or a spelling-only difference; the HPZ name used for it before (saved, learned from those purchases
// or picked on the screen); then — only when HPZ has an item whose words contain, or are contained in, the FV item's words — the user picks between
// those and "create new"; otherwise a new item is created in HPZ first (group and brand copied from FV's item).

import * as T from './tally.mjs';
import { buildStockItem, looseIndex } from './purchase.mjs';

export const FV_PARTY = /ferrari video\s*-\s*chennai/i;   // HPZ's ledger for FV (FV's Chennai books); not "Ferrari Video Private Limited", a different creditor

const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const money = (x) => round2(x).toFixed(2);
const nos = (q) => `${Number(q)} Nos`;
const itemKey = (name) => String(name || '').replace(/[?“”″ʺ"]/g, '"').replace(/[‘’′']/g, "'").replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
const shiftDays = (y, n) => { const d = new Date(`${y.slice(0, 4)}-${y.slice(4, 6)}-${y.slice(6, 8)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10).replace(/-/g, ''); };
const todayYmd = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replace(/-/g, '');
const pctOf = (name) => { const m = /(\d+(?:\.\d+)?)\s*%/.exec(name || ''); return m ? Number(m[1]) : null; };

// --- the FV sale as the numbers HPZ copies -------------------------------------------------------------------
// view = { number, date (yyyymmdd), optional, items: [{ item, qty, rate, amount }], party, taxable, cgst, sgst, cgstPct, sgstPct, tds, rounding, problems }
// `party` is what FV is owed; `rounding` is FV's own rounding amount (credit +), so  party = taxable + cgst + sgst − tds + rounding.

// From a Sales voucher read back from Tally (readSaleFull): the amounts exactly as FV holds them.
export function saleViewFromVoucher(v) {
  const problems = [];
  const party = v.ledgers.find((l) => l.isParty);
  const salesLedgers = new Set(v.items.map((i) => i.ledger).filter(Boolean));
  const sum = (re) => round2(v.ledgers.filter((l) => !l.isParty && re.test(l.ledger)).reduce((s, l) => s + l.amount, 0));
  const named = (re) => v.ledgers.find((l) => !l.isParty && re.test(l.ledger))?.ledger || '';
  for (const l of v.ledgers) {
    if (l.isParty || salesLedgers.has(l.ledger) || /^output (cgst|sgst)\b/i.test(l.ledger) || /^tds/i.test(l.ledger) || /round/i.test(l.ledger)) continue;
    problems.push(`the FV sale ${v.number} has a line "${l.ledger}" that Headphone Zone's purchase has no place for`);
  }
  if (!party) problems.push(`the FV sale ${v.number} has no party line`);
  const view = {
    number: v.number, date: v.date, optional: Boolean(v.optional), cancelled: Boolean(v.cancelled),
    items: v.items.map((i) => ({ item: i.item, qty: i.qty, rate: i.rate, amount: round2(i.amount) })),
    party: party ? round2(-party.amount) : 0,
    taxable: round2(v.ledgers.filter((l) => !l.isParty && salesLedgers.has(l.ledger)).reduce((s, l) => s + l.amount, 0)),
    cgst: sum(/^output cgst\b/i), sgst: sum(/^output sgst\b/i), cgstPct: pctOf(named(/^output cgst\b/i)), sgstPct: pctOf(named(/^output sgst\b/i)),
    tds: round2(-sum(/^tds/i)) || 0, rounding: sum(/round/i), problems,
  };
  return checkView(view);
}

// From the sale about to be posted (fvsale.computeSale's result and its template).
export function saleViewFromComputed({ number, date, sale, template, optional = false }) {
  return checkView({
    number, date, optional, cancelled: false,
    items: sale.rows.map((r) => ({ item: r.item, qty: r.qty, rate: r.rate, amount: round2(r.amount) })),
    party: sale.party, taxable: sale.taxable, cgst: sale.cgst, sgst: sale.sgst, cgstPct: template?.cgst?.pct ?? null, sgstPct: template?.sgst?.pct ?? null,
    tds: sale.tds || 0, rounding: sale.rounding || 0, problems: [],
  });
}

function checkView(view) {
  const itemsSum = round2(view.items.reduce((s, i) => s + i.amount, 0));
  if (!view.items.length) view.problems.push(`the FV sale ${view.number} has no items`);
  if (Math.abs(itemsSum - view.taxable) > 0.02) view.problems.push(`the items of ${view.number} add up to ${itemsSum.toFixed(2)} but the sales ledger holds ${view.taxable.toFixed(2)}`);
  const want = round2(view.taxable + view.cgst + view.sgst - view.tds + view.rounding);
  if (Math.abs(want - view.party) > 0.01) view.problems.push(`the FV sale ${view.number} does not add up: taxable + GST − TDS + rounding = ${want.toFixed(2)}, party total ${view.party.toFixed(2)}`);
  return view;
}

// --- the layout: HPZ's latest purchases from FV --------------------------------------------------------------
// `vouchers`: full purchase vouchers (readPurchaseVoucher), newest first. Each role (ledger names, godown, batch) comes from the newest voucher that has it.
// The Input CGST / SGST ledger is the one with the FV sale's tax rate (HPZ also has @2.5% / @14% ledgers).
export function templateFromHz(vouchers, { cgstPct = null, sgstPct = null } = {}) {
  const pick = (fn) => { for (const v of vouchers) { const r = fn(v); if (r) return r; } return null; };
  const tax = (kind, pct) => pick((v) => v.ledgers.find((l) => !l.isParty && new RegExp(`^input ${kind}\\b`, 'i').test(l.ledger) && (pct == null || pctOf(l.ledger) === pct))?.ledger);
  const first = vouchers[0];
  return {
    from: first ? `${first.number} of ${first.date}` : '',
    voucherType: first?.type || 'Purchase',
    party: pick((v) => v.ledgers.find((l) => l.isParty)?.ledger),
    purchaseLedger: pick((v) => v.items[0]?.ledger),
    cgst: tax('cgst', cgstPct), sgst: tax('sgst', sgstPct),
    tds: pick((v) => v.ledgers.find((l) => !l.isParty && /^tds/i.test(l.ledger))?.ledger),
    rounding: pick((v) => v.ledgers.find((l) => !l.isParty && /round/i.test(l.ledger))?.ledger),
    godown: pick((v) => v.items[0]?.godown), batch: pick((v) => v.items[0]?.batch) || 'Primary Batch',
  };
}

// An HPZ purchase that already books this FV sale: its reference is the FV number. Cancelled ones do not count.
export function findExisting(list, number) {
  const key = String(number || '').trim().toLowerCase();
  return (list || []).filter((v) => !v.cancelled && v.type === 'Purchase' && FV_PARTY.test(v.party) && String(v.reference || '').trim().toLowerCase() === key);
}

// Which HPZ stock item each FV item is. `nameLists`: Map(name -> [name, alias…]) of HPZ's stock items.
// same = the same name; alias = an alias of an HPZ item; spelling = the one HPZ item that differs only in case, spaces, hyphens or punctuation;
// new = HPZ has none (created); several = more than one HPZ item looks like it (blocked).
// `saved`: Map(FV name -> the HPZ name used for it). `choices`: { [FV name]: an HPZ item name, or NEW to create it }, what the screen picked.
// saved = the HPZ name used before; picked = chosen on the screen; ask = HPZ has look-alikes (`options`) and nothing was chosen yet.
export const NEW = '__new__';
const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
const subsetOf = (a, b) => { for (const w of a) if (!b.has(w)) return false; return true; };
// HPZ items whose words contain, or are contained in, the item's words — the same product under another name. The shorter side must have 3+ words
// (a lone "Accessory" is in everything). A different colour or size is not a subset, so a genuinely new variant is not offered as a look-alike.
export function lookAlikes(name, hzNames, limit = 6) {
  const w = words(name); if (w.size < 3) return [];
  const hits = [];
  for (const n of hzNames) {
    const x = words(n), small = Math.min(w.size, x.size);
    if (small >= 3 && (subsetOf(w, x) || subsetOf(x, w))) hits.push({ n, d: Math.abs(w.size - x.size) });
  }
  return hits.sort((a, b) => a.d - b.d || a.n.localeCompare(b.n)).slice(0, limit).map((h) => h.n);
}
export function matchItems(items, nameLists, { saved = new Map(), choices = {} } = {}) {
  const names = new Set(nameLists.keys()), alias = new Map(), byKey = new Map();
  for (const [name, list] of nameLists) {
    for (const a of list) if (a !== name && !alias.has(a)) alias.set(a, name);
    const k = itemKey(name); byKey.set(k, byKey.has(k) ? null : name);
  }
  const loose = looseIndex([...names]);
  return items.map((i) => {
    if (names.has(i.item)) return { ...i, hzItem: i.item, how: 'same' };
    if (alias.has(i.item)) return { ...i, hzItem: alias.get(i.item), how: 'alias' };
    const k = itemKey(i.item);
    if (byKey.has(k)) return byKey.get(k) ? { ...i, hzItem: byKey.get(k), how: 'spelling' } : { ...i, hzItem: i.item, how: 'several' };
    const l = loose(i.item);
    if (l) return { ...i, hzItem: l, how: 'spelling' };
    const pick = choices[i.item];
    if (pick === NEW) return { ...i, hzItem: i.item, how: 'new', chosen: true };
    if (pick && names.has(pick)) return { ...i, hzItem: pick, how: 'picked' };
    const before = saved.get(i.item);
    if (before && names.has(before)) return { ...i, hzItem: before, how: 'saved' };
    const options = lookAlikes(i.item, names);
    if (options.length) return { ...i, hzItem: i.item, how: 'ask', options, badPick: pick && !names.has(pick) ? pick : '' };
    return { ...i, hzItem: i.item, how: 'new' };
  });
}

// --- reading: everything the screen shows and the post re-checks ---------------------------------------------------
// The reads, each naming its company. Tests replace this object.
export function defaultIo({ fvCompany, hzCompany }) {
  const hz = (fn) => T.withCompany(hzCompany, fn), fv = (fn) => T.withCompany(fvCompany, fn);
  return {
    hzPurchases: (f, t) => hz(() => T.purchaseVouchersInRange(f, t)),
    readPurchase: (id, d) => hz(() => T.readPurchaseVoucher(id, d)),
    readParty: (id, d) => hz(() => T.readPurchaseParty(id, d)),
    hzNameLists: () => hz(() => T.stockItemNameLists()),
    hzGroups: () => hz(() => T.stockGroupsAndCategories()),
    fvItemDetails: () => fv(() => T.stockItemsDetailed()),
    hzLedgers: (names) => hz(() => T.existingLedgers(names)),
    hzGodowns: () => hz(() => T.listGodowns()),
    hzPeriod: () => hz(() => T.companyPeriod()),
    importMasters: (list) => T.importMasters(list, { company: hzCompany }),
    importVouchers: (list) => T.importVouchers(list, { company: hzCompany }),
  };
}

const dmy = (y) => `${y.slice(6, 8)}/${y.slice(4, 6)}/${y.slice(0, 4)}`;

// `view`: see saleViewFromVoucher. `masters`: filled here (name lists, groups, FV item details) so one request shares the slow reads with the next.
// Never throws for a Tally question: whatever stops the purchase is in `problems`.
export async function prepareHz(view, { fvCompany, hzCompany, io = null, masters = {}, saved = new Map(), choices = {} } = {}) {
  const out = { ok: false, problems: [...view.problems], warnings: [], company: hzCompany, number: view.number, date: view.date, view, lines: [], newItems: [], existing: [], done: null };
  if (view.cancelled) out.problems.push(`the FV sale ${view.number} is cancelled`);
  if (!hzCompany) { out.problems.push('Headphone Zone is not open in Tally — open Headphone Zone Pvt Ltd Chennai too (it can stay behind Ferrari Video) and Fetch again'); return out; }
  io ||= defaultIo({ fvCompany, hzCompany });
  try {
    // 1) Already there? (reference = the FV number)
    const today = todayYmd();
    const from = shiftDays(view.date, -3), to = [shiftDays(view.date, 90), today].sort()[0];
    const list = to >= from ? await io.hzPurchases(from, to) : [];
    // By the reference (the FV number) first; a purchase typed by hand with another or no reference is still found by its party and exact amount.
    out.existing = findExisting(list, view.number).map((v) => ({ number: v.number, date: v.date, optional: Boolean(v.optional), masterId: v.masterId }));
    if (!out.existing.length && view.party > 0) {
      const others = (list || []).filter((v) => !v.cancelled && v.type === 'Purchase' && FV_PARTY.test(v.party) && v.date >= view.date).slice(0, 8);
      for (const o of others) {
        const full = await io.readPurchase(o.masterId, o.date);
        const pl = full?.ledgers?.find((l) => l.isParty);
        if (pl && Math.abs(round2(pl.inr) - view.party) < 0.005) out.existing.push({ number: o.number, date: o.date, optional: Boolean(o.optional), masterId: o.masterId, reference: o.reference || '', byAmount: true });
      }
    }
    if (out.existing.length) {
      out.done = out.existing[0];
      out.problems.push(`already in Headphone Zone as purchase ${out.done.number} of ${dmy(out.done.date)}${out.done.optional ? ' (Optional)' : ''}${out.done.byAmount ? ` — its reference is "${out.done.reference}", not ${view.number}, but party and amount are the same` : ''}`);
    }

    // 2) The period of the HPZ company must cover the date.
    const period = await io.hzPeriod();
    if (period?.from && view.date < period.from) out.problems.push(`Headphone Zone's current period starts ${dmy(period.from)}, after the sale date ${dmy(view.date)}`);
    if (period?.to && view.date > period.to) out.problems.push(`Headphone Zone's current period ends ${dmy(period.to)}, before the sale date ${dmy(view.date)} — in Tally press Alt+F2 on Headphone Zone and set the period to the whole year`);

    // 3) The layout, copied from HPZ's latest purchases from FV.
    const recent = (await io.hzPurchases(shiftDays(today, -180), today))
      .filter((v) => !v.cancelled && !v.optional && v.type === 'Purchase' && FV_PARTY.test(v.party))
      .sort((a, b) => b.date.localeCompare(a.date) || Number(b.masterId) - Number(a.masterId)).slice(0, 6);
    if (!recent.length) { out.problems.push('no earlier purchase from Ferrari Video in Headphone Zone (last 180 days) to copy the ledgers from'); return out; }
    const full = [];
    for (const r of recent) { const v = await io.readPurchase(r.masterId, r.date); if (v) full.push(v); }
    const t = templateFromHz(full, { cgstPct: view.cgstPct, sgstPct: view.sgstPct });
    out.template = t;
    for (const [what, val] of [['the supplier ledger', t.party], ['the purchase ledger', t.purchaseLedger], ['the godown', t.godown], [`an Input CGST ledger at ${view.cgstPct ?? '?'}%`, t.cgst], [`an Input SGST ledger at ${view.sgstPct ?? '?'}%`, t.sgst]]) {
      if (!val) out.problems.push(`could not find ${what} on Headphone Zone's recent purchases from Ferrari Video`);
    }
    if (view.tds && !t.tds) out.problems.push('the FV sale has TDS but no recent HPZ purchase from Ferrari Video shows a TDS ledger');
    if (view.rounding && !t.rounding) out.problems.push('the FV sale has a rounding line but no recent HPZ purchase from Ferrari Video shows a round-off ledger');
    out.extras = await io.readParty(full[0].masterId, full[0].date);
    if (!out.extras?.gstin) out.warnings.push(`could not read ${t.party}'s GSTIN from the purchase ${full[0].number} — the voucher is sent without it`);

    // 4) Masters: ledgers and godown must exist in HPZ.
    const need = [t.party, t.purchaseLedger, t.cgst, t.sgst, view.tds ? t.tds : null, view.rounding ? t.rounding : null].filter(Boolean);
    const have = await io.hzLedgers(need);
    for (const l of need) if (!have.has(l)) out.problems.push(`ledger "${l}" not found in Headphone Zone`);
    if (t.godown && !(await io.hzGodowns()).includes(t.godown)) out.problems.push(`godown "${t.godown}" not found in Headphone Zone`);

    // 5) Items: the same item in HPZ, or a new one made like FV's.
    masters.hzNames ||= await io.hzNameLists();
    out.lines = matchItems(view.items, masters.hzNames, { saved, choices });
    for (const l of out.lines) {
      if (l.how === 'several') out.problems.push(`several Headphone Zone items look like "${l.item}" — it is not clear which one to use`);
      else if (l.how === 'ask') out.problems.push(`"${l.item}" is not a Headphone Zone item, but HPZ has similar ones (${l.options.slice(0, 3).map((o) => `"${o}"`).join(', ')}${l.options.length > 3 ? ', …' : ''}) — pick the right one, or choose "create as a new item"${l.badPick ? ` (the pick "${l.badPick}" is not in Headphone Zone)` : ''}`);
      else if (l.how === 'spelling') out.warnings.push(`"${l.item}" is "${l.hzItem}" in Headphone Zone (spelling differs) — posted under that item`);
      else if (l.how === 'alias') out.warnings.push(`"${l.item}" is an alias of "${l.hzItem}" in Headphone Zone — posted under that item`);
      else if (l.how === 'saved') out.warnings.push(`"${l.item}" is booked as "${l.hzItem}" in Headphone Zone, as before`);
    }
    const fresh = [...new Map(out.lines.filter((l) => l.how === 'new').map((l) => [l.item, l])).values()];
    if (fresh.length) {
      masters.fvDetail ||= new Map((await io.fvItemDetails()).map((i) => [i.name, i]));
      masters.hzGroups ||= await io.hzGroups();
      for (const l of fresh) {
        const d = masters.fvDetail.get(l.item), bad = [];
        if (!d) bad.push('it is not a stock item of Ferrari Video either');
        else {
          if (!d.parent) bad.push('no stock group on the Ferrari Video item'); else if (!masters.hzGroups.groups.includes(d.parent)) bad.push(`group "${d.parent}" is not in Headphone Zone`);
          if (!d.category) bad.push('no brand (category) on the Ferrari Video item'); else if (!masters.hzGroups.categories.includes(d.category)) bad.push(`brand "${d.category}" is not in Headphone Zone`);
        }
        if (/["\r\n]/.test(l.item)) bad.push('the name has a double quote or line break');
        if (l.item.length > 200) bad.push('the name is over 200 characters');
        if (bad.length) out.problems.push(`new item "${l.item}": ${bad.join(', ')}`);
        else out.newItems.push({ name: l.item, group: d.parent, category: d.category });
      }
      if (out.newItems.length) out.warnings.push(`${out.newItems.length} new stock item(s) will be created in Headphone Zone first: ${out.newItems.map((n) => `"${n.name}"`).join(', ')}`);
    }
  } catch (err) {
    out.problems.push(`Headphone Zone: ${err.message}`);
  }
  out.ok = !out.problems.length;
  return out;
}

// --- the voucher -----------------------------------------------------------------------------------------------
// Amounts are FV's with the sign turned round (Cr +, Dr −), so a sale that balances gives a purchase that balances.
export function buildHzVoucher(p, { optional = false } = {}) {
  const { view: s, template: t, extras: x = {} } = p;
  const cr = (v) => ({ amount: money(v), isdeemedpositive: false }), dr = (v) => ({ amount: money(-v), isdeemedpositive: true });
  const ledgerentries = [
    { ledgername: t.party, ispartyledger: true, ...cr(s.party), billallocations: [{ name: s.number, billtype: 'New Ref', amount: money(s.party) }] },
    { ledgername: t.cgst, ispartyledger: false, ...dr(s.cgst) },
    { ledgername: t.sgst, ispartyledger: false, ...dr(s.sgst) },
    ...(s.tds ? [{ ledgername: t.tds, ispartyledger: false, ...cr(s.tds) }] : []),
    ...(s.rounding ? [{ ledgername: t.rounding, ispartyledger: false, ...(s.rounding > 0 ? dr(s.rounding) : cr(-s.rounding)) }] : []),
  ];
  const allinventoryentries = p.lines.map((l) => ({
    stockitemname: l.hzItem, isdeemedpositive: true,
    rate: `${money(l.rate)}/Nos`, amount: money(-l.amount), actualqty: nos(l.qty), billedqty: nos(l.qty),
    batchallocations: [{ godownname: t.godown, batchname: t.batch, amount: money(-l.amount), actualqty: nos(l.qty), billedqty: nos(l.qty) }],
    accountingallocations: [{ ledgername: t.purchaseLedger, isdeemedpositive: true, amount: money(-l.amount) }],
  }));
  return {
    metadata: { type: 'Voucher', vchtype: t.voucherType, action: 'Create', objview: 'Invoice Voucher View' },
    date: s.date, effectivedate: s.date, referencedate: s.date, vouchertypename: t.voucherType,
    persistedview: 'Invoice Voucher View', vchentrymode: 'Item Invoice', isinvoice: true, ...(optional ? { isoptional: true } : {}),
    reference: s.number, narration: '',
    partyname: t.party, partyledgername: t.party, basicbasepartyname: t.party, partymailingname: x.mailingName || t.party,
    ...(x.gstin ? { partygstin: x.gstin } : {}), ...(x.gstRegistrationType ? { gstregistrationtype: x.gstRegistrationType } : {}),
    statename: x.state || x.placeOfSupply || '', placeofsupply: x.placeOfSupply || x.state || '', countryofresidence: 'India',
    consigneemailingname: x.consigneeName || '', consigneegstin: x.consigneeGstin || '', consigneestatename: x.consigneeState || '', consigneecountryname: x.consigneeCountry || 'India',
    ...(x.address?.length ? { address: x.address } : {}), ...(x.buyerName ? { basicbuyername: x.buyerName } : {}), ...(x.buyerAddress?.length ? { basicbuyeraddress: x.buyerAddress } : {}),
    ...(x.pincode ? { partypincode: x.pincode } : {}), ...(x.consigneePincode ? { consigneepincode: x.consigneePincode } : {}),
    ledgerentries, allinventoryentries,
  };
}

// The posted purchase read back and compared with what was sent. Returns the differences (empty: it matches).
export function compareHz(voucher, back, { optional = false } = {}) {
  const diffs = [];
  const got = (name) => round2(back.ledgers.filter((l) => l.ledger === name).reduce((s, l) => s + l.inr, 0));
  for (const l of voucher.ledgerentries) {
    const want = round2(Number(l.amount));
    if (want !== got(l.ledgername)) diffs.push(`${l.ledgername}: sent ${want.toFixed(2)}, Headphone Zone has ${got(l.ledgername).toFixed(2)}`);
  }
  const purchaseLedger = voucher.allinventoryentries[0]?.accountingallocations?.[0]?.ledgername;
  if (purchaseLedger) {
    const want = round2(voucher.allinventoryentries.reduce((s, e) => s + Number(e.amount), 0));
    if (want !== got(purchaseLedger)) diffs.push(`${purchaseLedger}: sent ${want.toFixed(2)}, Headphone Zone has ${got(purchaseLedger).toFixed(2)}`);
  }
  const key = (i) => `${String(i.item).trim().toLowerCase()}|${i.qty}|${round2(Math.abs(i.amount))}`;
  const sent = voucher.allinventoryentries.map((e) => ({ item: e.stockitemname, qty: parseFloat(e.billedqty), amount: Number(e.amount) })).map(key).sort();
  const held = back.items.map((i) => ({ item: i.item, qty: i.qty, amount: i.inr })).map(key).sort();
  if (JSON.stringify(sent) !== JSON.stringify(held)) diffs.push(`items: sent ${sent.length} line(s); Headphone Zone has ${held.length}`);
  if (Boolean(back.optional) !== Boolean(optional)) diffs.push(`the purchase is ${back.optional ? 'Optional' : 'regular'}, not ${optional ? 'Optional' : 'regular'} as sent`);
  if (String(back.reference || '').trim() !== voucher.reference) diffs.push(`reference is "${back.reference}", sent "${voucher.reference}"`);
  return diffs;
}

// --- posting ----------------------------------------------------------------------------------------------------
// `p`: the prepareHz result (ok). New items first (read back by name), then the voucher, then read back and compared. Never throws:
// the FV purchase and sale are already in by now, so a failure here is reported beside them and can be retried.
export async function postHz(p, { optional = false, io = null, fvCompany = '', log = () => {} } = {}) {
  io ||= defaultIo({ fvCompany, hzCompany: p.company });
  const itemsCreated = [];
  try {
    if (p.newItems.length) {
      let reply;
      try { reply = await io.importMasters(p.newItems.map(buildStockItem)); log('hz stock items', p.newItems, reply); }
      catch (err) { return { created: false, number: p.number, error: `creating the stock items in Headphone Zone failed: ${err.message}` }; }
      const names = await io.hzNameLists();
      const missing = p.newItems.filter((n) => !names.has(n.name)).map((n) => n.name);
      if (missing.length) return { created: false, number: p.number, error: `stock item(s) not created in Headphone Zone: ${missing.join(', ')}${replyErrors(reply)}` };
      itemsCreated.push(...p.newItems.map((n) => n.name));
    }
    const voucher = buildHzVoucher(p, { optional });
    let response;
    try { response = await io.importVouchers([voucher]); log(`hz purchase ${p.number}`, voucher, response); }
    catch (err) { return { created: false, number: p.number, itemsCreated, error: `Tally import failed: ${err.message}` }; }
    const from = shiftDays(p.date, -1), to = shiftDays(p.date, 1);
    const found = findExisting(await io.hzPurchases(from, to), p.number);
    if (found.length !== 1) {
      return { created: false, number: p.number, itemsCreated, error: `${found.length ? `${found.length} Headphone Zone purchases carry the reference ${p.number} — check Tally` : `the purchase is not in Headphone Zone after the import`}${replyErrors(response)}` };
    }
    const back = await io.readPurchase(found[0].masterId, found[0].date);
    const checks = back ? compareHz(voucher, back, { optional }) : ['could not read the purchase back from Headphone Zone'];
    return { created: true, number: found[0].number, date: found[0].date, masterId: found[0].masterId, amount: p.view.party, checks, optional: Boolean(found[0].optional), itemsCreated, voucher };
  } catch (err) {
    return { created: false, number: p.number, itemsCreated, error: err.message };
  }
}

function replyErrors(r) {
  const list = [...(r?.error_list || []), ...(r?.data?.error_list || [])].map((e) => (typeof e === 'string' ? e : e?.error || e?.message || JSON.stringify(e))).filter(Boolean);
  const res = r?.data?.import_result || r?.import_result;
  if (res && (Number(res.errors) || Number(res.exceptions))) list.push(`import result ${JSON.stringify(res)}`);
  return list.length ? ` — Tally said: ${list.join('; ')}` : '';
}
