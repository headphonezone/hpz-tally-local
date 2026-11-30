// A ledger whose name ends in a line break is not a usable ledger.   node test/ledger-linebreak.mjs
import assert from 'node:assert/strict';
const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
<LEDGER NAME="sreerana@gmail.com&#13;&#10;" RESERVEDNAME=""><PARENT TYPE="String">Sundry Debtors - Old Balance</PARENT></LEDGER>
<LEDGER NAME="clean@gmail.com" RESERVEDNAME=""><PARENT TYPE="String">Sundry Debtors</PARENT></LEDGER>
<LEDGER NAME="Mixed.Case@Gmail.com" RESERVEDNAME=""><PARENT TYPE="String">Sundry Debtors</PARENT></LEDGER>
<LEDGER NAME="A&amp;B Traders" RESERVEDNAME=""><PARENT TYPE="String">Sundry Debtors</PARENT></LEDGER>
</COLLECTION></DATA></BODY></ENVELOPE>`;
globalThis.fetch = async () => new Response(xml, { status: 200 });
const { allLedgerNamesByLower, hasControlChar } = await import('../lib/tally.mjs');
const m = await allLedgerNamesByLower();
assert.equal(m.has('sreerana@gmail.com'), false, 'the ledger with a line break in its name is not an existing ledger');
assert.equal(m.get('clean@gmail.com'), 'clean@gmail.com');
assert.equal(m.get('mixed.case@gmail.com'), 'Mixed.Case@Gmail.com', 'casing is kept');
assert.equal(m.get('a&b traders'), 'A&B Traders', 'entities are still decoded');
assert.equal(m.size, 3);
assert.ok(hasControlChar('x&#13;&#10;') && hasControlChar('x&#9;') && !hasControlChar('A&amp;B') && !hasControlChar('it&#39;s'));
console.log('ledger-linebreak: ok');
