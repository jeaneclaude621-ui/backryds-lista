// Inlärning av gångordning i en butik.
//
// Varje kategori har ett tal (score); lägre = tidigare i butiken.
// Under en handlingsrunda noteras i vilken ordning kategorierna bockas av.
// De kategorier som besökts får sedan byta tal sinsemellan så att de hamnar
// i den ordning du faktiskt gick, medan övriga kategorier ligger kvar.
// Ändringen viktas (WEIGHT) så att en enstaka avvikelse inte kastar om allt,
// men en tydlig ordning slår igenom redan efter en runda.

export const TRIP_GAP_MS = 90 * 60_000; // längre paus än så = ny handlingsrunda
export const WEIGHT = 0.7;

export function applyTripOrder(scores, seenInOrder) {
  const present = seenInOrder.filter((c) => scores[c] !== undefined);
  if (present.length < 2) return { ...scores };
  const sortedSlots = present.map((c) => scores[c]).sort((a, b) => a - b);
  const out = { ...scores };
  present.forEach((cat, i) => {
    const target = sortedSlots[i];
    out[cat] = round(scores[cat] * (1 - WEIGHT) + target * WEIGHT);
  });
  // Säkerställ strikt ordning bland de besökta (undvik oavgjort).
  for (let i = 1; i < present.length; i++) {
    const prev = out[present[i - 1]];
    if (out[present[i]] <= prev) out[present[i]] = round(prev + 0.01);
  }
  return out;
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}
