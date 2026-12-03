// strList: the lines of a Tally string list.   node test/tally-strlist.mjs
import assert from 'node:assert/strict';
import { strList } from '../lib/tally.mjs';
const xml = `<VOUCHER><ADDRESS.LIST TYPE="String"><ADDRESS>Room 211, Building A4</ADDRESS><ADDRESS>Bao&apos;an District,</ADDRESS><ADDRESS>China 518103</ADDRESS></ADDRESS.LIST>
<BASICBUYERADDRESS.LIST TYPE="String"><BASICBUYERADDRESS>63/18, Dev Apartment</BASICBUYERADDRESS><BASICBUYERADDRESS>Chennai - 600 020.</BASICBUYERADDRESS></BASICBUYERADDRESS.LIST>
<CONSIGNEEADDRESS.LIST><CONSIGNEEADDRESS>not this</CONSIGNEEADDRESS></CONSIGNEEADDRESS.LIST></VOUCHER>`;
assert.deepEqual(strList(xml, 'ADDRESS'), ['Room 211, Building A4', "Bao'an District,", 'China 518103']);
assert.deepEqual(strList(xml, 'BASICBUYERADDRESS'), ['63/18, Dev Apartment', 'Chennai - 600 020.']);
assert.deepEqual(strList('<X/>', 'ADDRESS'), []);
assert.deepEqual(strList('<ADDRESS.LIST TYPE="String"><ADDRESS TYPE="String">Line</ADDRESS></ADDRESS.LIST>', 'ADDRESS'), ['Line'], 'items with an attribute (ledger XML)');
console.log('tally-strlist: ok');
