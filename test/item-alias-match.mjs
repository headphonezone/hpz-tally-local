// Offline checks: a Unicommerce Sales / Credit Note line is matched to a Tally stock item by its own name first, then by one of its
// alias names; it is posted under the item's own name, and an alias that two items share is blocked, never guessed.
//   node test/item-alias-match.mjs
import assert from 'node:assert/strict';
import { itemIndex, resolveLineItem } from '../lib/itemmatch.mjs';

// The same normalisation the server uses for Sales (spaces around hyphens, case, quote marks).
const itemKey = (name) => String(name || '').replace(/[?“”″ʺ"]/g, '"').replace(/[‘’′']/g, "'")
  .replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();

const tally = new Map([
  ['1MORE - Penta Driver - In-ear Headphone', ['1MORE - Penta Driver - In-ear Headphone', '1MORE-Penta-Driver']],
  ['Klipsch-The Fives', ['Klipsch-The Fives']],
  // Live data (2026-12-12): one alias on two items.
  ['Moondrop-Droplet -Type-C with Mic', ['Moondrop-Droplet -Type-C with Mic', 'Moondrop-Droplet-Type-C']],
  ['Moondrop - Droplet - Type-C With Mic - In-Ear Headphone', ['Moondrop - Droplet - Type-C With Mic - In-Ear Headphone', 'Moondrop-Droplet-Type-C']],
  // An alias that is spelled like another item's name: the name wins.
  ['FiiO - JT1 - Black', ['FiiO - JT1 - Black']],
  ['FiiO - JT1 - Black - Old', ['FiiO - JT1 - Black - Old', 'FiiO - JT1 - Black']],
  ['Dekoni - Splitter - 64” length', ['Dekoni - Splitter - 64” length', 'DK-64']],
]);
const idx = itemIndex(tally, itemKey);

// By name, exactly and with spacing/case differences: as before this change.
assert.deepEqual(idx.match('Klipsch-The Fives'), { item: 'Klipsch-The Fives' });
assert.deepEqual(idx.match('Klipsch - The Fives'), { item: 'Klipsch-The Fives' });
assert.deepEqual(idx.match('Dekoni - Splitter - 64" length'), { item: 'Dekoni - Splitter - 64” length' });
// By alias, exactly and with spacing/case differences.
assert.deepEqual(idx.match('1MORE-Penta-Driver'), { item: '1MORE - Penta Driver - In-ear Headphone', alias: true });
assert.deepEqual(idx.match('1more - penta - driver'), { item: '1MORE - Penta Driver - In-ear Headphone', alias: true });
// Name first: "FiiO - JT1 - Black" is an item, so the other item's alias of that spelling does not take it.
assert.deepEqual(idx.match('FiiO - JT1 - Black'), { item: 'FiiO - JT1 - Black' });
// One alias, two items: not guessed.
assert.deepEqual(idx.match('Moondrop-Droplet-Type-C'), { ambiguous: ['Moondrop - Droplet - Type-C With Mic - In-Ear Headphone', 'Moondrop-Droplet -Type-C with Mic'] });
// Nothing matches.
assert.equal(idx.match('Chord - Mojo 2 - Silver'), null);
// Never falls back to an "Unboxed - " item: an unboxed name only matches if Tally has it as a name or an alias.
assert.equal(idx.match('Unboxed - Klipsch-The Fives'), null);

// What a Sales / Credit Note line gets: the item's own name, and a note (not a problem) when it came by alias.
const run = (item) => { const line = { item }, problems = [], warnings = []; resolveLineItem(idx, line, problems, warnings); return { item: line.item, problems, warnings }; };
assert.deepEqual(run('Klipsch - The Fives'), { item: 'Klipsch-The Fives', problems: [], warnings: [] });
const a = run('1MORE-Penta-Driver');
assert.equal(a.item, '1MORE - Penta Driver - In-ear Headphone');
assert.deepEqual(a.problems, []);
assert.match(a.warnings[0], /matched by alias of "1MORE - Penta Driver - In-ear Headphone"/);
const b = run('Moondrop-Droplet-Type-C');
assert.equal(b.item, 'Moondrop-Droplet-Type-C');
assert.match(b.problems[0], /alias of 2 items in Tally/);
const c = run('Chord - Mojo 2 - Silver');
assert.match(c.problems[0], /not found in Tally \(no stock item or alias matches\)/);

console.log('item-alias-match: ok');
