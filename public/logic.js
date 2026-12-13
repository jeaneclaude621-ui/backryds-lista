// Ren logik (ingen DOM) – används av appen och av testerna.

// "mjol" ska hitta "mjöl", "ag" ska hitta "ägg".
export function fold(s) {
  return String(s || '').toLowerCase().replace(/[åä]/g, 'a').replace(/ö/g, 'o').replace(/é/g, 'e');
}

const UNITS = '(?:st|kg|g|hg|l|dl|cl|ml|pkt|paket|förp|burk|burkar|flaskor|flaska|påse|påsar|bit|bitar)';

// "2 mjölk", "mjölk 2", "500 g köttfärs", "3st banan" → { qty, name }
export function parseQuantity(input) {
  const s = String(input || '').trim();
  let m = s.match(new RegExp(`^(\\d+(?:[.,]\\d+)?\\s*${UNITS}?)\\s+(.+)$`, 'i'));
  if (m) return { qty: m[1].replace(/\s+/g, ' ').trim(), name: m[2].trim() };
  m = s.match(new RegExp(`^(.+?)\\s+(\\d+(?:[.,]\\d+)?\\s*${UNITS}?)$`, 'i'));
  if (m) return { qty: m[2].replace(/\s+/g, ' ').trim(), name: m[1].trim() };
  return { qty: '', name: s };
}

function wordStarts(name, term) {
  return fold(name).split(/[\s-]+/).some((w) => w.startsWith(term));
}

// Sök i hushållets historik + baslistan. Hushållets vanliga varor rankas först.
export function search(query, { catalog, history, custom = {} }) {
  const terms = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const byKey = new Map();

  for (const h of history) {
    byKey.set(h.key, { name: h.name, category: custom[h.key] || h.category, count: h.count, last: h.last });
  }
  for (const c of catalog) {
    const k = c.name.toLowerCase();
    if (!byKey.has(k)) byKey.set(k, { name: c.name, category: custom[k] || c.category, count: 0 });
  }

  const hits = [];
  for (const entry of byKey.values()) {
    const f = fold(entry.name);
    if (!terms.every((t) => wordStarts(entry.name, t) || f.includes(t))) continue;
    let score = 0;
    if (f.startsWith(terms[0])) score += 50;
    else if (terms.every((t) => wordStarts(entry.name, t))) score += 30;
    else score += 5; // träff mitt i ett ord, t.ex. "färs" i "köttfärs"
    score += Math.min(entry.count, 40) * 3;
    score -= f.length * 0.2; // kortare namn först vid lika
    hits.push({ ...entry, score });
  }
  return hits.sort((a, b) => b.score - a.score);
}

export function guessCategory(name, { catalog, history, custom = {} }) {
  const k = String(name || '').trim().toLowerCase();
  if (custom[k]) return custom[k];
  const h = history.find((x) => x.key === k);
  if (h) return h.category;
  const exact = catalog.find((c) => c.name.toLowerCase() === k);
  if (exact) return exact.category;
  // "laktosfri mjölk" → mjölk → mejeri: leta efter en känd vara som sista ord.
  const words = fold(k).split(/\s+/);
  for (let i = words.length - 1; i >= 0; i--) {
    const hit = catalog.find((c) => fold(c.name) === words[i]);
    if (hit) return hit.category;
  }
  const best = search(k, { catalog, history, custom })[0];
  return best && best.score >= 30 ? best.category : 'ovrigt';
}

// Påfyllnad: varor ni köpt minst 3 gånger och som "borde" ha tagit slut.
export function dueSuggestions(history, onListNames, now) {
  const day = 86400_000;
  return history
    .filter((h) => h.count >= 3 && h.avgDays && h.avgDays >= 1 && !onListNames.has(h.name.toLowerCase()))
    .map((h) => ({ ...h, daysSince: Math.floor((now - h.last) / day) }))
    .filter((h) => h.daysSince >= h.avgDays * 0.9)
    .sort((a, b) => b.daysSince / b.avgDays - a.daysSince / a.avgDays);
}

export function frequentItems(history, onListNames) {
  return history
    .filter((h) => h.count >= 2 && !onListNames.has(h.name.toLowerCase()))
    .sort((a, b) => b.count - a.count);
}

// Gruppera varor per kategori i butikens gångordning.
export function sortForStore(items, scores, defaultOrder) {
  const pos = (cat) => scores[cat] ?? (defaultOrder.indexOf(cat) >= 0 ? defaultOrder.indexOf(cat) * 10 : 9999);
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it.category)) groups.set(it.category, []);
    groups.get(it.category).push(it);
  }
  return [...groups.entries()]
    .sort((a, b) => pos(a[0]) - pos(b[0]))
    .map(([category, list]) => ({
      category,
      items: list.sort((a, b) => a.name.localeCompare(b.name, 'sv')),
    }));
}
