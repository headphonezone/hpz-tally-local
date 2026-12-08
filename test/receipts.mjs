// Offline checks for the Material In tab: the Customer Return Receipt sheet -> Material In rows -> vouchers.
//   node test/receipts.mjs
import assert from 'node:assert/strict';
import { parseCsv, stampDate, readReceipts, buildReceiptReport, createMaterialIns } from '../lib/receipts.mjs';
import { materialInVoucher } from '../lib/tally.mjs';

// CSV: quotes, doubled quotes, a line break inside a field, CRLF, a last line without a line break
assert.deepEqual(parseCsv('a,b\r\n"x, y","he said ""hi"""\n"two\nlines",z'), [['a', 'b'], ['x, y', 'he said "hi"'], ['two\nlines', 'z']]);

// the sheet's two timestamp shapes, day first; impossible dates are refused
assert.equal(stampDate('22/05/2026 17:56:26'), '20260522');
assert.equal(stampDate('08/12/2026, 13:14:36'), '20261208');
assert.equal(stampDate('31/02/2026 10:00:00'), null);
assert.equal(stampDate('13/13/2026'), null);
assert.equal(stampDate(''), null);

const HEAD = 'Timestamp,Email address,Customer Name,Customer Email ID,Model Name,Quantity No,Order No,Return Status,Return Ref No';
const csv = [HEAD,
  '01/12/2026 10:00:00,s,Ann,ann@x.com,Item A,Qty -1,111,WCID,AAA100',                   // ready
  '02/12/2026 10:00:00,s,Bob,bob@x.com,Item A,Qty -2,222,WCID,BBB200',                   // already in Tally
  '03/12/2026 10:00:00,s,Cat,cat@x.com,Item A,Qty -1,333,WCID,CCC300',                   // first of a duplicate
  '04/12/2026 10:00:00,s,Cat,cat@x.com,Item A,Qty -1,334,WCID,CCC300',                   // second of it
  '04/12/2026 11:00:00,s,Dan,nobody@x.com,Item A,Qty -1,444,WCID,DDD400',                // no ledger yet: it will be created
  '04/12/2026 11:30:00,s,Dan2,nobody@x.com,Item A,Qty -1,445,WCID,DDD401',               // the same new customer again: one ledger
  '04/12/2026 11:40:00,s,Nomail,-,Item A,Qty -1,446,WCID,DDD402',                        // no email: no ledger can be made
  '04/12/2026 11:50:00,s,Badmail,not an email,Item A,Qty -1,447,WCID,DDD403',            // not an email
  '04/12/2026 12:00:00,s,Eve,eve@x.com,Item Unknown,Qty -1,555,WCID,EEE500',             // not a Tally item
  '05/12/2026 10:00:00,s,Fay,fay@x.com,Item A,Qty -1,666,RET,FFF600',                    // status RET, WCID-style, no Material In: check status
  '05/12/2026 11:00:00,s,Gus,gus@x.com,Item A,Qty -1,777,RET,RET60411',                  // a real return number: not listed
  '05/12/2026 12:00:00,s,Hal,hal@x.com,Item A,Qty -1,888,WCID,RET60412',                 // WCID status with a RET number: blocked
  '06/12/2026 10:00:00,s,Ivy,ivy@x.com,Item A,Qty -1,999,Return Good,III900',            // status Return Good, but WCID-style: check status
  '06/12/2026 11:00:00,s,Jon,jon@x.com,Item A,Qty -1,1010,Return Good,JJJ1010',          // has a Material In: not listed
  '30/11/2026 10:00:00,s,Old,ann@x.com,Item A,Qty -1,1,WCID,OLD100',                     // before the dates asked for
  '31/03/2026 10:00:00,s,Pre,ann@x.com,Item A,Qty -1,2,WCID,PRE100',                     // before this company's year
].join('\n');

const calls = { imported: [], masters: [], ledgers: ['ann@x.com', 'bob@x.com', 'cat@x.com', 'eve@x.com', 'fay@x.com', 'gus@x.com', 'hal@x.com', 'ivy@x.com', 'jon@x.com'] };
const tally = {
  activeCompany: async () => 'Headphone Zone Pvt Ltd Chennai - (from 1-Apr-26)',
  companyPeriod: async () => ({ from: '20260401', to: '20270331' }),
  voucherNumbersOfType: async () => ['BBB200', 'JJJ1010', ...calls.imported.map((v) => v.vouchernumber)],
  allLedgerNamesByLower: async () => new Map(calls.ledgers.map((n) => [n.toLowerCase(), n])),
  importMasters: async (list) => { calls.masters.push(...list); calls.ledgers.push(...list.map((l) => l.name)); return { status: '1' }; },
  existingLedgers: async (names) => new Set(names.filter((n) => calls.ledgers.includes(n))),
  stockItemUnits: async () => new Map([['Item A', 'Nos']]),
  importVouchers: async (list) => { calls.imported.push(...list); return { status: '1', data: { import_result: { created: list.length, errors: 0 } } }; },
};
const rep = await buildReceiptReport({ from: '20261201', to: '20261231' }, tally, { feed: async () => csv });
const by = Object.fromEntries(rep.rows.map((r) => [r.wcid, r]));
assert.equal(by.AAA100.status, 'ready');
assert.deepEqual([by.AAA100.party, by.AAA100.stockItem, by.AAA100.qty, by.AAA100.narration, by.AAA100.godown, by.AAA100.date], ['ann@x.com', 'Item A', ' 1.0 Nos', '111', 'Service Godown', '20261201']);
assert.equal(by.BBB200.status, 'done');
const ccc = rep.rows.filter((r) => r.wcid === 'CCC300');
assert.equal(ccc[0].status, 'ready'); assert.equal(ccc[0].narration, '333');                   // the first one
assert.equal(ccc.length, 2);
assert.equal(ccc[1].status, 'blocked'); assert.match(ccc[1].reason, /in the sheet twice/);
assert.equal(by.DDD400.status, 'ready'); assert.equal(by.DDD400.newLedger, true); assert.equal(by.DDD400.party, 'nobody@x.com'); assert.match(by.DDD400.reason, /new customer ledger will be created/);
assert.equal(by.DDD401.newLedger, true);
assert.equal(by.DDD402.status, 'blocked'); assert.match(by.DDD402.reason, /no customer email/);
assert.equal(by.DDD403.status, 'blocked'); assert.match(by.DDD403.reason, /"not an email" is not an email address/);
assert.equal(by.AAA100.newLedger, undefined);
assert.match(by.EEE500.reason, /"Item Unknown" is not a Tally stock item/);
assert.equal(by.FFF600.status, 'review'); assert.match(by.FFF600.reason, /Return Status is "RET".*change the status to WCID/);
assert.equal(by.RET60411, undefined);
assert.equal(by.RET60412.status, 'blocked'); assert.match(by.RET60412.reason, /return number/);
assert.equal(by.III900.status, 'review');
assert.equal(by.JJJ1010, undefined);
assert.equal(by.OLD100, undefined);
assert.deepEqual(rep.counts, { ready: 4, done: 1, blocked: 5, review: 2 });

// outside the company's period: held back (31 Mar is before 1 Apr)
const rep2 = await buildReceiptReport({ from: '20260301', to: '20260331' }, tally, { feed: async () => csv });
assert.equal(rep2.rows[0].status, 'blocked'); assert.match(rep2.rows[0].reason, /outside this company's period/);

// a sheet that lost a column says so; a sign-in page is not mistaken for data
assert.throws(() => readReceipts('Timestamp,Return Ref No\n01/12/2026 10:00:00,X', { from: '20261201', to: '20261231' }), /has no column/);

// the voucher: same structure and signs as FIO5237's Material In
const v = materialInVoucher({ wcid: 'AAA100', date: '20261201', party: 'ann@x.com', narration: '111', stockItem: 'Item A', qty: ' 1.0 Nos', godown: 'Service Godown', batchName: 'Primary Batch' });
assert.equal(v.metadata.vchtype, 'Material In'); assert.equal(v.vouchernumber, 'AAA100'); assert.equal(v.reference, 'AAA100'); assert.equal(v.narration, '111');
assert.equal(v.ledgerentries[0].isdeemedpositive, false); assert.equal(v.ledgerentries[0].amount, '0.00');
assert.equal(v.inventoryentriesin[0].isdeemedpositive, true); assert.equal(v.inventoryentriesin[0].batchallocations[0].godownname, 'Service Godown');
assert.equal(v.inventoryentriesout, undefined);

// posting: only ready rows, read back by number; a refused one says why
const out = await createMaterialIns(rep.rows, { report: rep, tally });
assert.equal(out.eligible, 4); assert.equal(out.created, 4); assert.equal(out.failed, 0); assert.equal(out.ledgersCreated, 1);
assert.deepEqual(calls.imported.map((x) => x.vouchernumber), ['AAA100', 'CCC300', 'DDD400', 'DDD401']);
assert.equal(calls.masters.length, 1);                                                     // two rows, one customer, one ledger
assert.deepEqual([calls.masters[0].name, calls.masters[0].parent, calls.masters[0].isbillwiseon, calls.masters[0].ledmailingdetails[0].mailingname], ['nobody@x.com', 'Sundry Debtors', true, 'Dan']);
// a ledger Tally did not make: that row's voucher is not sent, and it says why
const noLedger = { ...tally, voucherNumbersOfType: async () => calls.sent, importMasters: async () => ({ status: '0' }), existingLedgers: async () => new Set(), importVouchers: async (l) => { calls.sent = l.map((x) => x.vouchernumber); return { status: '1', data: { import_result: { created: l.length, errors: 0 } } }; } };
calls.sent = [];
const out3 = await createMaterialIns(rep.rows.filter((r) => ['AAA100', 'DDD400'].includes(r.wcid)), { report: rep, tally: noLedger });
assert.deepEqual(calls.sent, ['AAA100']);
assert.equal(out3.failed, 1); assert.match(out3.results.find((r) => r.wcid === 'DDD400').error, /customer ledger "nobody@x.com" could not be created/);
const refusing = { ...tally, importVouchers: async () => ({ status: '0', data: { import_result: { created: 0, errors: 1 } } }), voucherNumbersOfType: async () => [] };
const out2 = await createMaterialIns(rep.rows.filter((r) => r.wcid === 'AAA100'), { report: rep, tally: refusing });
assert.equal(out2.failed, 1); assert.match(out2.results[0].error, /Tally refused it \(1 error\)/);
await assert.rejects(createMaterialIns(rep.rows, { report: { company: 'Ferrari Video' }, tally }), /open company changed/);
console.log('receipts: ok');
