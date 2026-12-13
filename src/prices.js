// Prisjämförelse mot Willys och Hemköp (Axfood). Båda butikernas sökfält använder
// samma öppna JSON-sökning. Coop och ICA kräver butiks-id/nycklar, så där länkar vi
// till deras sök i stället.

const STORES = {
  willys: { label: 'Willys', host: 'www.willys.se' },
  hemkop: { label: 'Hemköp', host: 'www.hemkop.se' },
};

export const LINKS = {
  coop: (q) => `https://www.coop.se/handla/sok/?q=${encodeURIComponent(q)}`,
  ica: (q) => `https://handla.ica.se/sok?q=${encodeURIComponent(q)}`,
  willys: (q) => `https://www.willys.se/sok?q=${encodeURIComponent(q)}`,
  hemkop: (q) => `https://www.hemkop.se/sok?q=${encodeURIComponent(q)}`,
};

function num(v) {
  if (typeof v === 'number') return v;
  const m = String(v ?? '').replace(/\s/g, '').replace(',', '.').match(/\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function mapProduct(p) {
  const promo = Array.isArray(p.potentialPromotions) && p.potentialPromotions[0];
  const price = num(p.priceValue ?? p.price);
  const promoPrice = promo ? num(promo.price?.value ?? promo.price) : null;
  return {
    name: [p.name, p.manufacturer].filter(Boolean).join(', '),
    size: p.displayVolume || '',
    price,
    priceText: p.price || (price != null ? `${price.toFixed(2).replace('.', ',')} kr` : ''),
    compare: p.comparePrice ? `${p.comparePrice}${p.comparePriceUnit ? '/' + p.comparePriceUnit : ''}` : '',
    compareValue: num(p.comparePrice),
    promo: promo ? (promo.conditionLabel || promo.textLabel || promo.name || 'Erbjudande') : '',
    promoPrice: promoPrice && price && promoPrice < price ? promoPrice : null,
  };
}

async function searchAxfood(storeKey, query) {
  const { host } = STORES[storeKey];
  const res = await fetch(`https://${host}/search?q=${encodeURIComponent(query)}&size=6`, {
    headers: {
      accept: 'application/json',
      'accept-language': 'sv-SE,sv;q=0.9',
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`${STORES[storeKey].label} svarade ${res.status}`);
  const data = await res.json();
  const results = (data.results || data.products || []).map(mapProduct).filter((p) => p.price != null);
  return results;
}

// Välj ett rimligt billigt alternativ bland de mest relevanta träffarna:
// lägst jämförpris (kr/kg, kr/l) bland de 4 första, annars lägst pris.
export function pickBest(results) {
  const top = results.slice(0, 4);
  if (!top.length) return null;
  const effective = (p) => p.promoPrice ?? p.price;
  const withCompare = top.filter((p) => p.compareValue);
  const pool = withCompare.length >= 2 ? withCompare : top;
  return [...pool].sort((a, b) =>
    withCompare.length >= 2 ? a.compareValue - b.compareValue : effective(a) - effective(b))[0];
}

export async function comparePrices(queries) {
  const list = [...new Set(queries.map((q) => String(q).trim()).filter(Boolean))].slice(0, 20);
  const rows = await Promise.all(list.map(async (q) => {
    const row = { query: q, stores: {}, links: { coop: LINKS.coop(q), ica: LINKS.ica(q) } };
    await Promise.all(Object.keys(STORES).map(async (s) => {
      try {
        const best = pickBest(await searchAxfood(s, q));
        row.stores[s] = best ? { ...best, link: LINKS[s](q) } : { error: 'Ingen träff', link: LINKS[s](q) };
      } catch (err) {
        row.stores[s] = { error: String(err.message || err), link: LINKS[s](q) };
      }
    }));
    return row;
  }));

  const totals = {};
  for (const s of Object.keys(STORES)) {
    let sum = 0, found = 0;
    for (const r of rows) {
      const p = r.stores[s];
      if (p && p.price != null) { sum += p.promoPrice ?? p.price; found++; }
    }
    totals[s] = { label: STORES[s].label, sum: Math.round(sum * 100) / 100, found, of: rows.length };
  }
  const comparable = Object.entries(totals).filter(([, t]) => t.found === rows.length && rows.length);
  const cheapest = comparable.sort((a, b) => a[1].sum - b[1].sum)[0]?.[0] || null;
  return { rows, totals, cheapest, at: new Date().toISOString() };
}
