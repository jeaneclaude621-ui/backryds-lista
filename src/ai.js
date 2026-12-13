// AI-funktioner via Workers AI (ingår i Cloudflares gratiskvot).
import { CATEGORIES } from './categories.js';

const TEXT_MODEL = '@cf/meta/llama-3.1-8b-instruct';
const VISION_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
const VISION_FALLBACK = '@cf/meta/llama-3.2-11b-vision-instruct';

const KEYS = CATEGORIES.map((c) => c.key);
const CATEGORY_LIST = CATEGORIES.map((c) => `${c.key} = ${c.label}`).join('\n');

function textOf(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.response === 'string') return res.response;
  if (res.response && typeof res.response === 'object') return JSON.stringify(res.response);
  if (res.choices?.[0]?.message?.content) return res.choices[0].message.content;
  return JSON.stringify(res);
}

export function extractJson(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '');
  const start = t.search(/[[{]/);
  if (start < 0) return null;
  // Hitta matchande slut-parentes.
  const open = t[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) {
      try { return JSON.parse(t.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

const validKey = (k) => (KEYS.includes(k) ? k : null);

// Föreslå avdelning för varor som appen inte känner igen.
export async function suggestCategories(env, names) {
  const list = names.slice(0, 20).map((n) => String(n).slice(0, 60));
  if (!list.length) return {};
  const res = await env.AI.run(TEXT_MODEL, {
    messages: [
      { role: 'system', content: 'Du sorterar varor i en svensk matbutik. Svara ENDAST med JSON.' },
      {
        role: 'user',
        content: `Avdelningar (nyckel = namn):\n${CATEGORY_LIST}\n\nVälj den mest troliga avdelningen för varje vara. ` +
          `Svara med ett JSON-objekt där nyckeln är varans namn exakt som det står och värdet är avdelningens nyckel.\n\nVaror:\n` +
          list.map((n) => `- ${n}`).join('\n'),
      },
    ],
    max_tokens: 400,
    temperature: 0.1,
  });
  const parsed = extractJson(textOf(res)) || {};
  const out = {};
  for (const n of list) {
    const k = validKey(parsed[n]) || validKey(parsed[n.toLowerCase()]) ||
      validKey(Object.entries(parsed).find(([key]) => key.toLowerCase() === n.toLowerCase())?.[1]);
    if (k) out[n] = k;
  }
  return out;
}

const PROMPTS = {
  kyl: 'Bilden visar insidan av ett kylskåp.',
  skafferi: 'Bilden visar ett skafferi eller en hylla med torrvaror.',
  frys: 'Bilden visar insidan av en frys.',
  vara: 'Bilden visar en vara, förpackning eller tom förpackning som ska köpas igen.',
};

// Tolka ett foto: vad finns, och vad verkar saknas jämfört med det hushållet brukar ha.
export async function analyzePhoto(env, { image, mode, usual }) {
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(image || '')) throw new Error('Bilden saknas eller har fel format');
  if (image.length > 3_000_000) throw new Error('Bilden är för stor');
  const kind = PROMPTS[mode] ? mode : 'kyl';
  const usualList = (usual || []).slice(0, 40).map((n) => String(n).slice(0, 40));

  const instruction =
    `${PROMPTS[kind]} Svara på svenska och ENDAST med JSON i formatet ` +
    `{"found":[{"name":"vara","amount":"full|halv|nästan slut|okänt"}],"missing":["vara"]}. ` +
    (kind === 'vara'
      ? 'Lägg varans vanliga svenska namn (utan märke, t.ex. "havremjölk", "ketchup") i "missing" så att den hamnar på inköpslistan. "found" kan vara tom.'
      : `Lista synliga matvaror i "found" med enkla svenska namn (t.ex. "mjölk", "smör", "ägg"). ` +
        `I "missing" listar du varor som verkar slut eller nästan slut` +
        (usualList.length ? `, samt de av hushållets vanliga varor som inte syns: ${usualList.join(', ')}.` : '.')) +
    ' Hitta inte på varor du inte ser.';

  let res;
  try {
    res = await env.AI.run(VISION_MODEL, {
      messages: [{ role: 'user', content: [{ type: 'text', text: instruction }, { type: 'image_url', image_url: { url: image } }] }],
      max_tokens: 700,
      temperature: 0.2,
    });
  } catch (err) {
    // Reserv: Llama 3.2 Vision (kräver att Metas licens godkänts en gång).
    try {
      res = await env.AI.run(VISION_FALLBACK, { messages: [{ role: 'user', content: instruction }], image, max_tokens: 700 });
    } catch (e2) {
      if (/agree/i.test(String(e2.message))) {
        await env.AI.run(VISION_FALLBACK, { prompt: 'agree' });
        res = await env.AI.run(VISION_FALLBACK, { messages: [{ role: 'user', content: instruction }], image, max_tokens: 700 });
      } else {
        throw new Error('Bildtolkningen svarade inte: ' + (err.message || err));
      }
    }
  }

  const parsed = extractJson(textOf(res)) || {};
  const clean = (s) => String(s || '').trim().toLowerCase().slice(0, 60);
  const found = (Array.isArray(parsed.found) ? parsed.found : [])
    .map((f) => (typeof f === 'string' ? { name: clean(f), amount: 'okänt' } : { name: clean(f.name), amount: String(f.amount || 'okänt').slice(0, 20) }))
    .filter((f) => f.name);
  const missing = [...new Set((Array.isArray(parsed.missing) ? parsed.missing : [])
    .map((m) => clean(typeof m === 'string' ? m : m?.name)).filter(Boolean))];
  // Det som är "nästan slut" hör också till förslagen.
  for (const f of found) if (/slut/.test(f.amount) && !missing.includes(f.name)) missing.push(f.name);
  return { found: found.slice(0, 40), missing: missing.slice(0, 30) };
}
