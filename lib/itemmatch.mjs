// Which Tally stock item a product name (from Unicommerce or RMS) is.
// In this order: the item's own name exactly; its name spelled differently only as `keyFn` allows (case, spaces…);
// then one of the item's alias names, exactly and then the same way. A name always wins over an alias, and an
// alias that belongs to more than one item is never guessed: the caller blocks it (agreed with the business, 2026-12-12).
// `nameLists`: Map(name -> [name, alias…]) as listStockItemsWithAliases() reads it.
export function itemIndex(nameLists, keyFn) {
  const names = new Set(nameLists.keys());
  const byKey = new Map([...names].map((n) => [keyFn(n), n]));
  const aliasExact = new Map(), aliasByKey = new Map();
  const add = (m, k, item) => { if (!k) return; if (!m.has(k)) m.set(k, new Set()); m.get(k).add(item); };
  for (const [item, list] of nameLists) {
    for (const a of list || []) if (a && a !== item) { add(aliasExact, a, item); add(aliasByKey, keyFn(a), item); }
  }
  return {
    size: names.size,
    // { item } by name; { item, alias: true } by alias; { ambiguous: [items] }; or null when nothing matches.
    match(name) {
      if (names.has(name)) return { item: name };
      const k = keyFn(name);
      if (byKey.has(k)) return { item: byKey.get(k) };
      const hit = aliasExact.get(name) || aliasByKey.get(k);
      if (!hit) return null;
      return hit.size > 1 ? { ambiguous: [...hit].sort() } : { item: [...hit][0], alias: true };
    },
  };
}

// The line's item, put under Tally's own name, with the problem or note it gives: shared by Sales and Credit Notes.
export function resolveLineItem(index, line, problems, warnings) {
  const m = index.match(line.item);
  if (m?.item) {
    if (m.alias) warnings.push(`item "${line.item}" matched by alias of "${m.item}" — posted under that item`);
    line.item = m.item;
  } else if (m?.ambiguous) {
    problems.push(`stock item "${line.item}" is an alias of ${m.ambiguous.length} items in Tally (${m.ambiguous.map((n) => `"${n}"`).join(', ')}) — cannot tell which`);
  } else {
    problems.push(`stock item "${line.item}" not found in Tally (no stock item or alias matches)`);
  }
}
