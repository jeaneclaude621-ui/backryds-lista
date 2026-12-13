// AI-agentens ingång: en MCP-server (för Claude) och ett enkelt REST-API.
// Åtkomst sker med en hemlig agentnyckel i adressen, som skapas i appens meny
// och kan dras tillbaka där.
import { comparePrices } from './prices.js';
import { CATEGORIES } from './categories.js';

const CAT = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));

export function roomFor(env, householdId) {
  return env.ROOM.get(env.ROOM.idFromName(householdId));
}

export async function roomSnapshot(env, householdId) {
  const res = await roomFor(env, householdId).fetch('https://room/internal/snapshot');
  return res.json();
}

export async function roomOp(env, householdId, op, userName = 'AI-agent') {
  const res = await roomFor(env, householdId).fetch('https://room/internal/op', {
    method: 'POST',
    body: JSON.stringify({ op, user: { name: userName } }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Åtgärden misslyckades');
  return data;
}

function listView(snap) {
  const scores = snap.orders?.[snap.stores?.[0]?.id] || {};
  const open = snap.items.filter((i) => !i.checked)
    .sort((a, b) => (scores[a.category] ?? 999) - (scores[b.category] ?? 999) || a.name.localeCompare(b.name, 'sv'));
  return {
    store: snap.stores?.[0]?.name || null,
    items: open.map((i) => ({ name: i.name, qty: i.qty || '', note: i.note || '', department: CAT[i.category] || 'Övrigt', added_by: i.added_by || '' })),
    in_cart: snap.items.filter((i) => i.checked).map((i) => i.name),
  };
}

function usualView(snap) {
  const now = Date.now();
  return (snap.history || []).slice(0, 30).map((h) => ({
    name: h.name, times_bought: h.count,
    every_days: h.avgDays ? Math.round(h.avgDays) : null,
    days_since: Math.floor((now - h.last) / 86400_000),
  }));
}

// ---------- verktyg ----------
const TOOLS = [
  {
    name: 'get_shopping_list',
    description: 'Hämta familjens aktuella inköpslista (Backryds Lista): varor som ska köpas, med antal, anteckning och avdelning, sorterade i butikens gångordning.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_items',
    description: 'Lägg till varor på inköpslistan. Dubbletter slås ihop automatiskt.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, qty: { type: 'string', description: 't.ex. "2" eller "500 g"' }, note: { type: 'string' } },
            required: ['name'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'check_off_items',
    description: 'Bocka av varor (t.ex. när de lagts i en varukorg på nätet). Ange varornas namn som de står på listan.',
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } }, required: ['names'] },
  },
  {
    name: 'compare_prices',
    description: 'Jämför priser hos Willys och Hemköp för varorna på listan (eller för angivna sökord). Returnerar billigaste rimliga alternativ per vara, erbjudanden och totalsumma per butik, plus söklänkar till Coop och ICA. Stäm alltid av förslagen med användaren innan något läggs i en varukorg.',
    inputSchema: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' }, description: 'Valfritt. Utelämna för hela listan.' } } },
  },
  {
    name: 'get_usual_items',
    description: 'Varor familjen brukar köpa, hur ofta och hur länge sedan senaste köpet. Bra för att föreslå vad som behöver fyllas på.',
    inputSchema: { type: 'object', properties: {} },
  },
];

export async function runTool(env, householdId, name, args = {}) {
  switch (name) {
    case 'get_shopping_list':
      return listView(await roomSnapshot(env, householdId));
    case 'add_items': {
      const items = (args.items || []).filter((i) => i && i.name).slice(0, 60);
      await roomOp(env, householdId, { op: 'addMany', items });
      return { added: items.map((i) => i.name) };
    }
    case 'check_off_items': {
      await roomOp(env, householdId, { op: 'checkByName', names: (args.names || []).slice(0, 60) });
      return { checked: args.names || [] };
    }
    case 'compare_prices': {
      let queries = args.queries;
      if (!queries || !queries.length) queries = listView(await roomSnapshot(env, householdId)).items.map((i) => i.name);
      if (!queries.length) return { message: 'Listan är tom.' };
      return comparePrices(queries);
    }
    case 'get_usual_items':
      return usualView(await roomSnapshot(env, householdId));
    default:
      throw new Error('Okänt verktyg: ' + name);
  }
}

// ---------- MCP (Streamable HTTP, tillståndslöst, JSON-svar) ----------
export async function handleMcp(request, env, householdId) {
  if (request.method === 'GET') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  let payload;
  try { payload = await request.json(); } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
  }
  const batch = Array.isArray(payload);
  const msgs = batch ? payload : [payload];
  const replies = [];
  for (const m of msgs) {
    const r = await handleRpc(m, env, householdId);
    if (r) replies.push(r);
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0]);
}

async function handleRpc(msg, env, householdId) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'backryds-lista', title: 'Backryds Lista', version: '1.0.0' },
        instructions: 'Familjens delade inköpslista. Hämta listan, jämför priser hos Willys och Hemköp och stäm av förslagen med användaren innan något läggs i en varukorg. Bocka av varor som lagts i korgen.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      try {
        const result = await runTool(env, householdId, params?.name, params?.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: Array.isArray(result) ? { items: result } : result });
      } catch (err) {
        return ok({ content: [{ type: 'text', text: 'Fel: ' + (err.message || err) }], isError: true });
      }
    }
    case 'resources/list': return ok({ resources: [] });
    case 'prompts/list': return ok({ prompts: [] });
    default:
      return fail(-32601, 'Okänd metod: ' + method);
  }
}
