// Offline checks: Headphone Zone's purchase from a Ferrari Video sale, against HPZ's real purchase #370 (for FV FVC/26-27/0203, 7-Dec-2026) and
// FV's real sale FVC/26-27/0206 (8-Dec-2026, Optional), both read from Tally 2026-12-09.
//   node test/hz-purchase.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { saleViewFromVoucher, saleViewFromComputed, templateFromHz, findExisting, matchItems, lookAlikes, NEW, buildHzVoucher, compareHz, prepareHz, postHz } from '../lib/hzpurchase.mjs';
import { computeSale, templateFrom } from '../lib/fvsale.mjs';

const hz370 = JSON.parse(readFileSync(new URL('./fixtures/hz-purchase-370.json', import.meta.url), 'utf8'));
const fv0206 = JSON.parse(readFileSync(new URL('./fixtures/fv-sale-0206.json', import.meta.url), 'utf8'));
const extras = { party: 'Ferrari Video - Chennai', mailingName: 'Ferrari Video - Chennai', gstin: '33ANCPS8280K1ZK', gstRegistrationType: 'Regular', state: 'Tamil Nadu', placeOfSupply: 'Tamil Nadu',
  address: ['63/18, First Main Road,', 'Gandhi Nagar, Adyar,', 'Chennai - 600 020.'], buyerAddress: ['63/18, Dev Apartment, Ist Main Road,', 'Gandhi Nagar, Adyar,', 'Chennai - 600 020.'],
  consigneeGstin: '33AAECH2136D1Z7', consigneeState: 'Tamil Nadu', consigneeName: 'HEADPHONE ZONE PRIVATE LIMITED', consigneeCountry: 'India', buyerName: 'Headphone Zone Pvt Ltd Chennai - (from 1-Apr-26)' };

// FV's sale 0203 as FV holds it: HPZ's purchase #370 with every sign turned round (that is what the 25 compared pairs showed).
const fv0203 = {
  number: 'FVC/26-27/0203', date: '20261207', optional: false, cancelled: false,
  items: hz370.items.map((i) => ({ item: i.item, qty: i.qty, rate: i.price, amount: Math.abs(i.inr), godown: i.godown, batch: i.batch, ledger: 'Sale GST' })),
  ledgers: [{ ledger: 'Headphone Zone Private Limited', amount: -1294262, isParty: true }, { ledger: 'Sale GST', amount: 1097762.93 }, { ledger: 'Output CGST @9%', amount: 98798.66 },
    { ledger: 'Output SGST @9%', amount: 98798.66 }, { ledger: 'Tds Receivable on Sale', amount: -1098 }, { ledger: 'Rounding Off', amount: -0.25 }],
};

// --- the FV sale as numbers
const v203 = saleViewFromVoucher(fv0203);
assert.deepEqual(v203.problems, []);
assert.equal(v203.party, 1294262); assert.equal(v203.taxable, 1097762.93); assert.equal(v203.cgst, 98798.66); assert.equal(v203.sgst, 98798.66);
assert.equal(v203.tds, 1098); assert.equal(v203.rounding, -0.25); assert.equal(v203.cgstPct, 9); assert.equal(v203.items.length, 12);

// a sale with a line HPZ has no place for, one whose figures do not add up, one with no TDS
assert.match(saleViewFromVoucher({ ...fv0203, ledgers: [...fv0203.ledgers, { ledger: 'Freight Out', amount: 10 }] }).problems.join(), /Freight Out/);
assert.match(saleViewFromVoucher({ ...fv0203, ledgers: fv0203.ledgers.map((l) => (l.isParty ? { ...l, amount: -1294300 } : l)) }).problems.join(), /does not add up/);
{
  const noTds = saleViewFromVoucher({ ...fv0203, ledgers: fv0203.ledgers.filter((l) => !/^Tds/.test(l.ledger)).map((l) => (l.isParty ? { ...l, amount: -1295360 } : l)) });
  assert.equal(noTds.tds, 0); assert.deepEqual(noTds.problems, []);
}

// --- the layout from HPZ's own purchase
const tpl = templateFromHz([hz370], { cgstPct: 9, sgstPct: 9 });
assert.deepEqual({ ...tpl, from: '' }, { from: '', voucherType: 'Purchase', party: 'Ferrari Video - Chennai', purchaseLedger: 'Purchase GST', cgst: 'Input CGST @9%', sgst: 'Input SGST@9%',
  tds: 'TDS on Purchase', rounding: 'Round Off', godown: 'Chennai Wh -Good', batch: 'Primary Batch' });
assert.equal(templateFromHz([hz370], { cgstPct: 14, sgstPct: 14 }).cgst, null, 'no Input CGST at another rate');

// --- the voucher: HPZ's #370 rebuilt from FV's 0203 must read back identical to what Tally holds
const lines203 = matchItems(v203.items, new Map(hz370.items.map((i) => [i.item, [i.item]])));
assert.ok(lines203.every((l) => l.how === 'same'));
const prep203 = { view: v203, template: tpl, extras, lines: lines203 };
const vch = buildHzVoucher(prep203, { optional: false });
assert.equal(vch.reference, 'FVC/26-27/0203'); assert.equal(vch.date, '20261207'); assert.equal(vch.vouchertypename, 'Purchase'); assert.equal(vch.narration, '');
assert.equal(vch.vouchernumber, undefined, 'the number is automatic'); assert.equal(vch.isoptional, undefined);
assert.equal(vch.basicbuyername, 'Headphone Zone Pvt Ltd Chennai - (from 1-Apr-26)');
assert.equal(vch.partygstin, '33ANCPS8280K1ZK'); assert.equal(vch.consigneegstin, '33AAECH2136D1Z7'); assert.deepEqual(vch.basicbuyeraddress, extras.buyerAddress);
const byLedger = Object.fromEntries(vch.ledgerentries.map((l) => [l.ledgername, l.amount]));
assert.deepEqual(byLedger, { 'Ferrari Video - Chennai': '1294262.00', 'Input CGST @9%': '-98798.66', 'Input SGST@9%': '-98798.66', 'TDS on Purchase': '1098.00', 'Round Off': '0.25' });
assert.deepEqual(vch.ledgerentries[0].billallocations, [{ name: 'FVC/26-27/0203', billtype: 'New Ref', amount: '1294262.00' }]);
const total = vch.ledgerentries.reduce((s, l) => s + Number(l.amount), 0) + vch.allinventoryentries.reduce((s, e) => s + Number(e.amount), 0);
assert.ok(Math.abs(total) < 0.005, `voucher balances (${total})`);
assert.equal(vch.allinventoryentries[0].stockitemname, 'EPZ - P40 - Standard - (3.5mm + 4.4mm) - In-Ear Headphone');
assert.equal(vch.allinventoryentries[0].amount, '-353657.39'); assert.equal(vch.allinventoryentries[0].rate, '8625.79/Nos');
assert.equal(vch.allinventoryentries[0].batchallocations[0].godownname, 'Chennai Wh -Good');
assert.deepEqual(compareHz(vch, hz370, { optional: false }), [], 'what Tally holds for #370 is what we would have sent');
assert.match(compareHz(vch, hz370, { optional: true }).join(), /regular, not Optional/);
assert.match(compareHz({ ...vch, ledgerentries: vch.ledgerentries.map((l) => (l.ledgername === 'Round Off' ? { ...l, amount: '0.30' } : l)) }, hz370).join(), /Round Off: sent 0.30/);
assert.equal(buildHzVoucher(prep203, { optional: true }).isoptional, true);

// --- FV's real sale 0206 (Optional): rounding on the other side, balanced
const v206 = saleViewFromVoucher(fv0206);
assert.deepEqual(v206.problems, []); assert.equal(v206.optional, true);
assert.equal(v206.party, 541544); assert.equal(v206.rounding, -0.2); assert.equal(v206.tds, 459);
const vch206 = buildHzVoucher({ view: v206, template: tpl, extras, lines: matchItems(v206.items, new Map()) }, { optional: true });
assert.equal(vch206.isoptional, true);
assert.equal(Object.fromEntries(vch206.ledgerentries.map((l) => [l.ledgername, l.amount]))['Round Off'], '0.20');
assert.ok(Math.abs(vch206.ledgerentries.reduce((s, l) => s + Number(l.amount), 0) + vch206.allinventoryentries.reduce((s, e) => s + Number(e.amount), 0)) < 0.005);
{ // a positive FV rounding is a debit in HPZ
  const pos = saleViewFromVoucher({ ...fv0206, ledgers: fv0206.ledgers.map((l) => (/Rounding/.test(l.ledger) ? { ...l, amount: 0.4 } : l.isParty ? { ...l, amount: -541544.4 } : l)) });
  const e = buildHzVoucher({ view: pos, template: tpl, extras, lines: matchItems(pos.items, new Map()) }).ledgerentries.find((l) => l.ledgername === 'Round Off');
  assert.equal(e.amount, '-0.40'); assert.equal(e.isdeemedpositive, true);
}

// --- the same figures from the sale about to be posted (fvsale.computeSale)
{
  const real0175 = JSON.parse(readFileSync(new URL('./fixtures/fv-sale-0175.json', import.meta.url), 'utf8'));
  const { template } = templateFrom(real0175);
  const sale = computeSale([{ item: 'Item A', qty: 3, rate: 1000.5 }, { item: 'Item B', qty: 1, rate: 99.99 }], template);
  const v = saleViewFromComputed({ number: 'FVC/26-27/0300', date: '20261210', sale, template });
  assert.deepEqual(v.problems, []); assert.equal(v.party, sale.party); assert.equal(v.cgstPct, template.cgst.pct);
  const e = buildHzVoucher({ view: v, template: tpl, extras, lines: matchItems(v.items, new Map()) });
  assert.ok(Math.abs(e.ledgerentries.reduce((s, l) => s + Number(l.amount), 0) + e.allinventoryentries.reduce((s, x) => s + Number(x.amount), 0)) < 0.005, 'a computed sale also gives a balanced purchase');
}

// --- already there?
const hdr = (o) => ({ number: '370', date: '20261207', type: 'Purchase', party: 'Ferrari Video - Chennai', reference: 'FVC/26-27/0203', cancelled: false, optional: false, masterId: '3003050', ...o });
assert.equal(findExisting([hdr()], 'FVC/26-27/0203').length, 1);
assert.equal(findExisting([hdr({ reference: ' fvc/26-27/0203 ' })], 'FVC/26-27/0203').length, 1, 'case and spaces do not matter');
assert.equal(findExisting([hdr({ cancelled: true })], 'FVC/26-27/0203').length, 0, 'a cancelled one does not count');
assert.equal(findExisting([hdr({ party: 'Sony India (P) Ltd.' })], 'FVC/26-27/0203').length, 0);
assert.equal(findExisting([hdr()], 'FVC/26-27/0204').length, 0);

// --- items
{
  const names = new Map([['Audeze - MM-100 - Open Back - Over Ear Headphone', ['Audeze - MM-100 - Open Back - Over Ear Headphone']],
    ['iBasso - D18 Crotalus', ['iBasso - D18 Crotalus', 'IB D18']], ['Chord - Hugo M Scaler Remote Control - Accessory', ['Chord - Hugo M Scaler Remote Control - Accessory']],
    ['Dup - One', ['Dup - One']], ['dup  -  one', ['dup  -  one']]]);
  const r = matchItems([{ item: 'Audeze - MM-100 - Open Back - Over Ear Headphone', qty: 1, rate: 1, amount: 1 }, { item: 'IB D18', qty: 1, rate: 1, amount: 1 },
    { item: 'Audeze - mm-100 - open back - over ear headphone', qty: 1, rate: 1, amount: 1 }, { item: 'Chord - Hugo M Scaler - Remote Control - Accessory', qty: 1, rate: 1, amount: 1 },
    { item: 'Brand New Thing', qty: 1, rate: 1, amount: 1 }, { item: 'DUP - ONE', qty: 1, rate: 1, amount: 1 }], names);
  assert.deepEqual(r.map((x) => x.how), ['same', 'alias', 'spelling', 'spelling', 'new', 'several']);
  assert.equal(r[1].hzItem, 'iBasso - D18 Crotalus');
  assert.equal(r[3].hzItem, 'Chord - Hugo M Scaler Remote Control - Accessory');
}

// --- prepareHz against a stub Tally
const hdr203 = hdr();
const stub = (over = {}) => {
  const calls = [];
  const io = {
    hzPurchases: async (f, t) => { calls.push(['list', f, t]); return [hdr203]; },
    readPurchase: async () => hz370,
    readParty: async () => extras,
    hzNameLists: async () => new Map(hz370.items.map((i) => [i.item, [i.item]])),
    hzGroups: async () => ({ groups: ['Headphones', 'Accessories'], categories: ['iBasso', 'FiiO'] }),
    fvItemDetails: async () => [{ name: 'NEW ITEM', parent: 'Headphones', category: 'iBasso' }, { name: 'NO GROUP ITEM', parent: 'Gone Group', category: 'iBasso' }],
    hzLedgers: async (names) => new Set(names), hzGodowns: async () => ['Chennai Wh -Good', 'Defective'], hzPeriod: async () => ({ from: '20260401', to: '20270331' }),
    ...over,
  };
  return { io, calls };
};
const newView = (o = {}) => ({ ...v203, number: 'FVC/26-27/0207', date: '20261209', problems: [], ...o });
{
  const { io } = stub();
  const p = await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.deepEqual(p.problems, []); assert.equal(p.ok, true); assert.equal(p.newItems.length, 0); assert.equal(p.done, null); assert.equal(p.template.tds, 'TDS on Purchase');
  // already booked
  const done = await prepareHz({ ...v203 }, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.equal(done.ok, false); assert.equal(done.done.number, '370'); assert.match(done.problems.join(), /already in Headphone Zone as purchase 370/);
}
{
  // a new item: copied from FV's item; one whose group HPZ lacks is blocked
  const { io } = stub();
  const v = newView({ items: [...v203.items, { item: 'NEW ITEM', qty: 2, rate: 10, amount: 20 }], taxable: 1097782.93, cgst: 98800.46, sgst: 98800.46 });
  v.party = Math.round((v.taxable + v.cgst + v.sgst - v.tds + v.rounding) * 100) / 100;
  const p = await prepareHz(v, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.deepEqual(p.problems, []); assert.deepEqual(p.newItems, [{ name: 'NEW ITEM', group: 'Headphones', category: 'iBasso' }]);
  assert.match(p.warnings.join(), /1 new stock item/);
  const bad = await prepareHz({ ...v, items: [...v203.items, { item: 'NO GROUP ITEM', qty: 2, rate: 10, amount: 20 }] }, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.match(bad.problems.join('\n'), /new item "NO GROUP ITEM": group "Gone Group" is not in Headphone Zone/);
  const unknown = await prepareHz({ ...v, items: [...v203.items, { item: 'GHOST', qty: 2, rate: 10, amount: 20 }] }, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.match(unknown.problems.join('\n'), /"GHOST": it is not a stock item of Ferrari Video either/);
}
{
  const { io } = stub({ hzLedgers: async (names) => new Set(names.filter((n) => n !== 'Input SGST@9%')) });
  assert.match((await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io })).problems.join(), /ledger "Input SGST@9%" not found in Headphone Zone/);
  assert.match((await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io: stub({ hzGodowns: async () => ['Defective'] }).io })).problems.join(), /godown "Chennai Wh -Good" not found/);
  assert.match((await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io: stub({ hzPeriod: async () => ({ from: '20260401', to: '20261130' }) }).io })).problems.join(), /period ends 30\/11\/2026/);
  assert.match((await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io: stub({ hzPurchases: async () => [] }).io })).problems.join(), /no earlier purchase from Ferrari Video/);
  assert.match((await prepareHz(newView(), { fvCompany: 'FV', hzCompany: null })).problems.join(), /Headphone Zone is not open in Tally/);
  assert.match((await prepareHz(newView({ cancelled: true }), { fvCompany: 'FV', hzCompany: 'HZ', io: stub().io })).problems.join(), /is cancelled/);
  assert.match((await prepareHz(newView({ cgstPct: 14, sgstPct: 14 }), { fvCompany: 'FV', hzCompany: 'HZ', io: stub().io })).problems.join(), /Input CGST ledger at 14%/);
  const boom = await prepareHz(newView(), { fvCompany: 'FV', hzCompany: 'HZ', io: stub({ hzPeriod: async () => { throw new Error('Tally timed out'); } }).io });
  assert.match(boom.problems.join(), /Headphone Zone: Tally timed out/); assert.equal(boom.ok, false);
}

// --- postHz against a stub: new items first, then the voucher, then the read-back
{
  const order = [], posted = [];
  const items = [{ name: 'NEW ITEM', group: 'Headphones', category: 'iBasso' }];
  const names = new Map(hz370.items.map((i) => [i.item, [i.item]]));
  const io = {
    importMasters: async (list) => { order.push('masters'); names.set(list[0].name, [list[0].name]); return { status: '1' }; },
    importVouchers: async (list) => { order.push('voucher'); posted.push(...list); return { status: '1', data: { import_result: { created: 1, errors: 0 } } }; },
    hzNameLists: async () => names,
    hzPurchases: async () => (posted.length ? [hdr({ reference: 'FVC/26-27/0203' })] : []),
    readPurchase: async () => hz370,
  };
  const p = { view: v203, template: tpl, extras, lines: lines203, newItems: items, company: 'HZ', number: 'FVC/26-27/0203', date: '20261207' };
  const logged = [];
  const r = await postHz(p, { optional: false, io, log: (w) => logged.push(w) });
  assert.deepEqual(order, ['masters', 'voucher']); assert.equal(r.created, true); assert.deepEqual(r.checks, []); assert.deepEqual(r.itemsCreated, ['NEW ITEM']);
  assert.equal(r.number, '370'); assert.equal(r.amount, 1294262); assert.deepEqual(logged, ['hz stock items', 'hz purchase FVC/26-27/0203']);

  // items that Tally did not create stop the voucher
  const io2 = { ...io, hzNameLists: async () => new Map(), importMasters: async () => ({ status: '0', error_list: ['Name already exists'] }), importVouchers: async () => { throw new Error('must not be reached'); } };
  const stopped = await postHz(p, { io: io2 });
  assert.equal(stopped.created, false); assert.match(stopped.error, /stock item\(s\) not created in Headphone Zone: NEW ITEM.*Name already exists/);

  // Tally refuses the voucher
  posted.length = 0;
  const refused = await postHz({ ...p, newItems: [] }, { io: { ...io, importVouchers: async () => ({ status: '0', data: { import_result: { created: 0, errors: 1 } } }), hzPurchases: async () => [] } });
  assert.equal(refused.created, false); assert.match(refused.error, /not in Headphone Zone after the import — Tally said: import result/);

  // read back differs (Tally kept a different round-off): reported, not hidden
  const wrong = { ...hz370, ledgers: hz370.ledgers.map((l) => (l.ledger === 'Round Off' ? { ...l, inr: 0.5 } : l)) };
  const diff = await postHz({ ...p, newItems: [] }, { io: { ...io, readPurchase: async () => wrong, hzPurchases: async () => [hdr()] } });
  assert.equal(diff.created, true); assert.match(diff.checks.join(), /Round Off: sent 0.25, Headphone Zone has 0.50/);
}
// --- look-alikes: the same product under another name is offered; a different colour is not
{
  const hzNames = ['KZ - Vader - Pro - 3 - Tuning Edition - With Mic - In-Ear Headphone', 'KZ - Vader - Pro - 4 - Tuning Edition - Without Mic - In-Ear Headphone', 'iBasso Jr. - Gelato - Black - With Mic - In-Ear Headphone',
    'Headphone Zone X FiiO - JD1 - 3.5mm With Mic - In-Ear Headphone', 'Accessory'];
  assert.deepEqual(lookAlikes('KZ - Vader - Pro - Tuning Edition - With Mic - In-Ear Headphone', hzNames), [hzNames[0]], 'extra words in HPZ: only the matching variant');
  assert.deepEqual(lookAlikes('iBasso Jr. - Gelato - Blue - With Mic - In-Ear Headphone', hzNames), [], 'Blue is not Black');
  assert.deepEqual(lookAlikes('FiiO X Headphone Zone - JD1 - 3.5mm With Mic - In-Ear Headphone', hzNames), [hzNames[3]], 'same words, other order');
  assert.deepEqual(lookAlikes('Some Accessory', hzNames), [], 'under 3 words is never offered');
  const fvKz = { item: 'KZ - Vader - Pro - Tuning Edition - With Mic - In-Ear Headphone', qty: 1, rate: 1, amount: 1 };
  const lists = new Map(hzNames.map((n) => [n, [n]]));
  const ask = matchItems([fvKz], lists)[0];
  assert.equal(ask.how, 'ask'); assert.deepEqual(ask.options, [hzNames[0]]);
  assert.equal(matchItems([fvKz], lists, { choices: { [fvKz.item]: hzNames[0] } })[0].how, 'picked');
  assert.equal(matchItems([fvKz], lists, { choices: { [fvKz.item]: hzNames[0] } })[0].hzItem, hzNames[0]);
  const forced = matchItems([fvKz], lists, { choices: { [fvKz.item]: NEW } })[0];
  assert.equal(forced.how, 'new'); assert.equal(forced.hzItem, fvKz.item);
  const saved = matchItems([fvKz], lists, { saved: new Map([[fvKz.item, hzNames[0]]]) })[0];
  assert.equal(saved.how, 'saved'); assert.equal(saved.hzItem, hzNames[0]);
  assert.equal(matchItems([fvKz], lists, { saved: new Map([[fvKz.item, 'Gone Item']]) })[0].how, 'ask', 'a saved name HPZ no longer has is ignored');
  assert.equal(matchItems([fvKz], lists, { choices: { [fvKz.item]: 'Not In HPZ' } })[0].badPick, 'Not In HPZ');
  // an exact HPZ item always wins over a saved name or a pick
  assert.equal(matchItems([{ ...fvKz, item: hzNames[1] }], lists, { saved: new Map([[hzNames[1], hzNames[0]]]), choices: { [hzNames[1]]: hzNames[0] } })[0].how, 'same');
  assert.equal(matchItems([{ item: 'iBasso Jr. - Gelato - Blue - With Mic - In-Ear Headphone', qty: 1, rate: 1, amount: 1 }], lists)[0].how, 'new');

  // prepareHz: a look-alike blocks until it is answered; the answer unblocks it
  const kzView = newView({ items: [{ ...fvKz, qty: 2, rate: 100, amount: 200 }], taxable: 200, cgst: 18, sgst: 18, tds: 0, rounding: 0, party: 236 });
  const kzIo = stub({ hzNameLists: async () => new Map([...lists]), fvItemDetails: async () => [{ name: fvKz.item, parent: 'Headphones', category: 'iBasso' }] }).io;
  const waiting = await prepareHz(kzView, { fvCompany: 'FV', hzCompany: 'HZ', io: kzIo });
  assert.equal(waiting.ok, false); assert.match(waiting.problems.join(' '), /"KZ - Vader - Pro - Tuning Edition - With Mic - In-Ear Headphone" is not a Headphone Zone item, but HPZ has similar ones/);
  assert.equal(waiting.newItems.length, 0, 'nothing is created while the question is open');
  const picked = await prepareHz(kzView, { fvCompany: 'FV', hzCompany: 'HZ', io: kzIo, choices: { [fvKz.item]: hzNames[0] } });
  assert.deepEqual(picked.problems, []); assert.equal(picked.lines[0].hzItem, hzNames[0]); assert.equal(picked.newItems.length, 0);
  assert.equal(buildHzVoucher({ ...picked, view: kzView }, {}).allinventoryentries[0].stockitemname, hzNames[0], 'the voucher uses the HPZ name');
  const made = await prepareHz(kzView, { fvCompany: 'FV', hzCompany: 'HZ', io: kzIo, choices: { [fvKz.item]: NEW } });
  assert.deepEqual(made.problems, []); assert.equal(made.newItems.length, 1);
  const known = await prepareHz(kzView, { fvCompany: 'FV', hzCompany: 'HZ', io: kzIo, saved: new Map([[fvKz.item, hzNames[0]]]) });
  assert.deepEqual(known.problems, []); assert.match(known.warnings.join(), /booked as "KZ - Vader - Pro - 3/);
}
// --- a purchase typed by hand with the wrong or no reference is still found, by party + exact amount
{
  const typed = { ...hdr203, reference: '0203', masterId: '999' };   // HPZ #98 style: reference is not the FV number
  const io = stub({ hzPurchases: async () => [typed] }).io;
  const f = await prepareHz({ ...v203 }, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.equal(f.ok, false); assert.equal(f.done.byAmount, true); assert.equal(f.done.reference, '0203');
  assert.match(f.problems.join(), /already in Headphone Zone as purchase .* its reference is "0203", not FVC\/26-27\/0203/);
  // a different amount is not mistaken for it
  const g = await prepareHz({ ...v203, party: v203.party + 1 }, { fvCompany: 'FV', hzCompany: 'HZ', io });
  assert.equal(g.done, null);
}
console.log('hz-purchase: all checks passed');
