// Kör: node test/run.mjs   (Node 22+, inga beroenden)
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e); process.exitCode = 1; }
}

// ---------------- WebAuthn ----------------
const wa = await import(pathToFileURL(join(root, 'src/webauthn.js')));
const { b64urlEncode, sha256 } = wa;

function cborEncode(v) {
  const out = [];
  const head = (major, n) => {
    if (n < 24) out.push((major << 5) | n);
    else if (n < 256) out.push((major << 5) | 24, n);
    else out.push((major << 5) | 25, n >> 8, n & 255);
  };
  const enc = (x) => {
    if (typeof x === 'number') x >= 0 ? head(0, x) : head(1, -1 - x);
    else if (typeof x === 'string') { const b = new TextEncoder().encode(x); head(3, b.length); out.push(...b); }
    else if (x instanceof Uint8Array) { head(2, x.length); out.push(...x); }
    else if (x instanceof Map) { head(5, x.size); for (const [k, val] of x) { enc(k); enc(val); } }
  };
  enc(v);
  return new Uint8Array(out);
}

function rawToDer(raw) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.slice(i); if (b[0] & 0x80) b = Uint8Array.of(0, ...b); return [0x02, b.length, ...b]; };
  const r = int(raw.slice(0, 32)), s = int(raw.slice(32));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

const rpId = 'lista.example.dev';
const origin = 'https://lista.example.dev';

async function fakeAuthenticator() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const b64d = (s) => Uint8Array.from(Buffer.from(s, 'base64url'));
  const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, b64d(jwk.x)], [-3, b64d(jwk.y)]]);
  const credId = crypto.getRandomValues(new Uint8Array(16));
  return { kp, cose, credId };
}

async function makeRegistration(auth, challenge, opts = {}) {
  const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge, origin: opts.origin || origin }));
  const rpHash = await sha256(opts.rpId || rpId);
  const coseBytes = cborEncode(auth.cose);
  const authData = new Uint8Array([...rpHash, 0x45, 0, 0, 0, 0, ...new Uint8Array(16), 0, auth.credId.length, ...auth.credId, ...coseBytes]);
  const att = cborEncode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  return { clientDataJSON: b64urlEncode(clientData), attestationObject: b64urlEncode(att) };
}

async function makeAssertion(auth, challenge, counter = 0) {
  const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
  const rpHash = await sha256(rpId);
  const authData = new Uint8Array([...rpHash, 0x05, (counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255]);
  const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, auth.kp.privateKey, signed));
  return { clientDataJSON: b64urlEncode(clientData), authenticatorData: b64urlEncode(authData), signature: b64urlEncode(rawToDer(raw)) };
}

console.log('WebAuthn');
const auth = await fakeAuthenticator();
let stored;
await test('registrering med ES256 godkänns', async () => {
  const res = await makeRegistration(auth, 'abc123');
  stored = await wa.verifyRegistration({ response: res, expectedChallenge: 'abc123', expectedOrigin: origin, rpId });
  assert.equal(stored.alg, -7);
  assert.equal(stored.credentialId, b64urlEncode(auth.credId));
});
await test('registrering med fel utmaning nekas', async () => {
  const res = await makeRegistration(auth, 'abc123');
  await assert.rejects(wa.verifyRegistration({ response: res, expectedChallenge: 'annat', expectedOrigin: origin, rpId }));
});
await test('registrering från fel domän nekas', async () => {
  const res = await makeRegistration(auth, 'x', { rpId: 'evil.example' });
  await assert.rejects(wa.verifyRegistration({ response: res, expectedChallenge: 'x', expectedOrigin: origin, rpId }));
});
const cred = () => ({ public_key: stored.publicKey, alg: stored.alg, counter: 0 });
await test('inloggning med rätt nyckel godkänns', async () => {
  const res = await makeAssertion(auth, 'chal1');
  const r = await wa.verifyAuthentication({ response: res, expectedChallenge: 'chal1', expectedOrigin: origin, rpId, credential: cred() });
  assert.equal(r.newCounter, 0);
});
await test('inloggning med annan nyckel nekas', async () => {
  const other = await fakeAuthenticator();
  const res = await makeAssertion(other, 'chal2');
  await assert.rejects(wa.verifyAuthentication({ response: res, expectedChallenge: 'chal2', expectedOrigin: origin, rpId, credential: cred() }), /Signaturen/);
});
await test('räknare som går bakåt nekas', async () => {
  const res = await makeAssertion(auth, 'chal3', 3);
  await assert.rejects(wa.verifyAuthentication({ response: res, expectedChallenge: 'chal3', expectedOrigin: origin, rpId, credential: { ...cred(), counter: 7 } }));
});

// ---------------- Logik ----------------
console.log('Sök och sortering');
const logic = await import(pathToFileURL(join(root, 'public/logic.js')));
const { CATALOG } = await import(pathToFileURL(join(root, 'public/catalog.js')));
const hist = [
  { name: 'Mjölk', key: 'mjölk', count: 30, last: Date.now() - 5 * 86400_000, avgDays: 4, category: 'mejeri' },
  { name: 'Kaffe', key: 'kaffe', count: 8, last: Date.now() - 12 * 86400_000, avgDays: 9, category: 'kaffe' },
];
await test('"mj" ger mjölk först', () => {
  assert.equal(logic.search('mj', { catalog: CATALOG, history: hist })[0].name, 'Mjölk');
});
await test('"mjol" hittar mjöl utan prickar', () => {
  assert.ok(logic.search('mjol', { catalog: CATALOG, history: [] }).some((h) => h.name === 'mjöl'));
});
await test('"ag" hittar ägg', () => {
  assert.ok(logic.search('ag', { catalog: CATALOG, history: [] }).slice(0, 5).some((h) => h.name === 'ägg'));
});
await test('"färs" hittar köttfärs', () => {
  assert.ok(logic.search('färs', { catalog: CATALOG, history: [] }).some((h) => h.name === 'köttfärs'));
});
await test('antal tolkas', () => {
  assert.deepEqual(logic.parseQuantity('2 mjölk'), { qty: '2', name: 'mjölk' });
  assert.deepEqual(logic.parseQuantity('500 g köttfärs'), { qty: '500 g', name: 'köttfärs' });
  assert.deepEqual(logic.parseQuantity('banan 6'), { qty: '6', name: 'banan' });
  assert.deepEqual(logic.parseQuantity('7up'), { qty: '', name: '7up' });
});
await test('kategori gissas', () => {
  assert.equal(logic.guessCategory('laktosfri mjölk', { catalog: CATALOG, history: [] }), 'mejeri');
  assert.equal(logic.guessCategory('ärtor', { catalog: CATALOG, history: [] }) !== undefined, true);
  assert.equal(logic.guessCategory('xyzzy', { catalog: CATALOG, history: [] }), 'ovrigt');
});
await test('påfyllnad föreslår kaffe men inte mjölk som står på listan', () => {
  const due = logic.dueSuggestions(hist, new Set(['mjölk']), Date.now());
  assert.deepEqual(due.map((d) => d.name), ['Kaffe']);
});
await test('sortering följer butikens ordning', () => {
  const groups = logic.sortForStore(
    [{ name: 'Mjölk', category: 'mejeri' }, { name: 'Banan', category: 'frukt' }, { name: 'Bröd', category: 'brod' }],
    { mejeri: 1, frukt: 5, brod: 3 }, ['frukt', 'brod', 'mejeri']);
  assert.deepEqual(groups.map((g) => g.category), ['mejeri', 'brod', 'frukt']);
});

const ordering = await import(pathToFileURL(join(root, 'src/ordering.js')));
await test('en handlingsrunda flyttar kategorier i gångordning', () => {
  const scores = { frukt: 0, brod: 10, mejeri: 50, frys: 160 };
  const out = ordering.applyTripOrder(scores, ['mejeri', 'frukt']);
  assert.ok(out.mejeri < out.frukt, JSON.stringify(out));
  assert.equal(out.frys, 160);
});

// ---------------- Rummet (Durable Object) ----------------
console.log('Realtidsrummet');
const tmpRoot = mkdtempSync(join(tmpdir(), 'room-'));
const tmp = join(tmpRoot, 'src');
mkdirSync(tmp); mkdirSync(join(tmpRoot, 'public'));
for (const f of ['categories.js', 'ordering.js']) writeFileSync(join(tmp, f), readFileSync(join(root, 'src', f)));
for (const f of ['catalog.js', 'logic.js']) writeFileSync(join(tmpRoot, 'public', f), readFileSync(join(root, 'public', f)));
writeFileSync(join(tmp, 'room.js'), readFileSync(join(root, 'src/room.js'), 'utf8')
  .replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'));
globalThis.WebSocketRequestResponsePair = class { constructor(a, b) { this.a = a; this.b = b; } };
const { HouseholdRoom } = await import(pathToFileURL(join(tmp, 'room.js')));

function fakeCtx() {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...binds) {
      if (!binds.length && query.trim().split(';').filter((s) => s.trim()).length > 1) { db.exec(query); const a = []; a.toArray = () => a; return a; }
      const rows = db.prepare(query).all(...binds.map((b) => (b === undefined ? null : b)));
      rows.toArray = () => rows;
      return rows;
    },
  };
  return { storage: { sql }, setWebSocketAutoResponse() {}, getWebSockets: () => [], acceptWebSocket() {} };
}

const room = new HouseholdRoom(fakeCtx(), {});
room.ensureDefaultStore('Willys Uppsala Björkgatan');
const storeId = room.snapshot({}).stores[0].id;
const anna = { id: 'u1', name: 'Anna' };
let t0 = Date.UTC(2026, 11, 13, 10, 0, 0);

await test('standardbutik skapas', () => {
  assert.equal(room.snapshot({}).stores[0].name, 'Willys Uppsala Björkgatan');
});
await test('lägga till och slå ihop dubbletter', () => {
  room.handle({ op: 'add', id: 'a', name: 'Mjölk', category: 'mejeri' }, anna, t0);
  room.handle({ op: 'add', id: 'b', name: 'mjölk', qty: '2' }, anna, t0);
  const items = room.snapshot({}).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].qty, '2');
});
await test('avbockning sparar historik och ångra tar bort den', () => {
  room.handle({ op: 'check', id: 'a', checked: true, storeId }, anna, t0);
  assert.equal(room.historyFor('Mjölk').count, 1);
  room.handle({ op: 'check', id: 'a', checked: false, storeId }, anna, t0);
  assert.equal(room.historyFor('Mjölk').count, 0);
});
await test('butiken lär sig gångordningen', () => {
  room.handle({ op: 'add', id: 'c', name: 'Banan', category: 'frukt' }, anna, t0);
  room.handle({ op: 'add', id: 'd', name: 'Glass', category: 'frys' }, anna, t0);
  // I just den här butiken ligger frysen först och frukten sist.
  room.handle({ op: 'check', id: 'd', checked: true, storeId }, anna, t0 + 60_000);
  room.handle({ op: 'check', id: 'a', checked: true, storeId }, anna, t0 + 120_000);
  room.handle({ op: 'check', id: 'c', checked: true, storeId }, anna, t0 + 180_000);
  const o = room.orderFor(storeId);
  assert.ok(o.frys < o.mejeri && o.mejeri < o.frukt, JSON.stringify(o));
});
await test('töm korgen tar bort avbockade', () => {
  const out = room.handle({ op: 'clearChecked' }, anna, t0);
  assert.equal(out[0].ids.length, 3);
  assert.equal(room.snapshot({}).items.length, 0);
});
await test('kategori som användaren valt kommer ihåg', () => {
  room.handle({ op: 'add', id: 'e', name: 'Oatly iKaffe', category: 'mejeri' }, anna, t0);
  room.handle({ op: 'remove', id: 'e' }, anna, t0);
  room.handle({ op: 'add', id: 'f', name: 'oatly ikaffe' }, anna, t0);
  assert.equal(room.snapshot({}).items[0].category, 'mejeri');
});
await test('manuell ordning sparas', () => {
  room.handle({ op: 'setOrder', storeId, categories: ['dryck', 'frukt'] }, anna, t0);
  const o = room.orderFor(storeId);
  assert.ok(o.dryck < o.frukt && o.frukt < o.brod);
});
await test('ny butik får standardordning', () => {
  room.handle({ op: 'addStore', id: 's2', name: 'ICA Kvantum Gnista' }, anna, t0);
  assert.equal(room.snapshot({}).stores.length, 2);
  assert.equal(room.orderFor('s2').frukt, 0);
});

await test('okänd vara utan kategori gissas från baslistan', () => {
  room.handle({ op: 'add', id: 'g', name: 'bananer' }, anna, t0);
  room.handle({ op: 'add', id: 'h', name: 'Sriracha' }, anna, t0);
  room.handle({ op: 'add', id: 'i', name: 'Zyxwq' }, anna, t0);
  const byId = Object.fromEntries(room.snapshot({}).items.map((i) => [i.id, i.category]));
  assert.equal(byId.h, 'kryddor');
  assert.equal(byId.i, 'ovrigt');
});
await test('vald avdelning uppdaterar varan och kommer ihåg', () => {
  const out = room.handle({ op: 'setCategory', name: 'zyxwq', category: 'snacks' }, anna, t0);
  assert.ok(out.some((m) => m.type === 'item' && m.item.category === 'snacks'));
  room.handle({ op: 'remove', id: 'i' }, anna, t0);
  room.handle({ op: 'add', id: 'j', name: 'Zyxwq' }, anna, t0);
  assert.equal(room.getItem('j').category, 'snacks');
});
await test('favoriter', () => {
  room.handle({ op: 'favorite', name: 'Kaffe', on: true }, anna, t0);
  assert.equal(room.snapshot({}).favorites[0].category, 'kaffe');
  room.handle({ op: 'favorite', name: 'Kaffe', on: false }, anna, t0);
  assert.equal(room.snapshot({}).favorites.length, 0);
});
await test('agenten lägger till flera och bockar av via namn', () => {
  room.handle({ op: 'addMany', items: [{ name: 'Ost', qty: '1' }, { name: 'Smör' }] }, { name: 'AI-agent' }, t0);
  room.handle({ op: 'checkByName', names: ['ost'], storeId }, { name: 'AI-agent' }, t0 + 1000);
  const items = room.snapshot({}).items;
  assert.equal(items.find((i) => i.name === 'Ost').checked, 1);
  assert.equal(items.find((i) => i.name === 'Smör').checked, 0);
});

// ---------------- AI, priser och agent ----------------
console.log('AI-hjälp, priser och agent');
for (const f of ['ai.js', 'prices.js', 'agent.js']) writeFileSync(join(tmp, f), readFileSync(join(root, 'src', f)));
const ai = await import(pathToFileURL(join(tmp, 'ai.js')));
const prices = await import(pathToFileURL(join(tmp, 'prices.js')));
const agent = await import(pathToFileURL(join(tmp, 'agent.js')));

await test('JSON plockas ur AI-svar med text runt', () => {
  assert.deepEqual(ai.extractJson('Här: ```json\n{"found":[],"missing":["mjölk"]}\n``` klart'), { found: [], missing: ['mjölk'] });
});
await test('AI-förslag på avdelning valideras', async () => {
  const env = { AI: { run: async () => ({ response: '{"Sriracha": "kryddor", "Plutt": "hittepå"}' }) } };
  assert.deepEqual(await ai.suggestCategories(env, ['Sriracha', 'Plutt']), { Sriracha: 'kryddor' });
});
await test('fotoanalys tar med det som nästan är slut', async () => {
  const env = { AI: { run: async () => ({ response: '{"found":[{"name":"Mjölk","amount":"nästan slut"},{"name":"smör","amount":"full"}],"missing":["ägg"]}' }) } };
  const r = await ai.analyzePhoto(env, { image: 'data:image/jpeg;base64,AAAA', mode: 'kyl', usual: ['ägg'] });
  assert.deepEqual(r.missing.sort(), ['mjölk', 'ägg']);
});

const fakeAxfood = (host) => ({ results: [
  { name: 'Mellanmjölk', manufacturer: 'Arla', price: '17,90 kr', priceValue: 17.9, comparePrice: '11,93 kr', comparePriceUnit: 'l', displayVolume: '1,5l' },
  { name: 'Mellanmjölk', manufacturer: 'Garant', price: '14,50 kr', priceValue: host.includes('hemkop') ? 15.5 : 14.5, comparePrice: host.includes('hemkop') ? '10,33 kr' : '9,67 kr', comparePriceUnit: 'l', displayVolume: '1,5l',
    potentialPromotions: host.includes('willys') ? [{ conditionLabel: '2 för 25 kr', price: { value: 12.5 } }] : [] },
] });
globalThis.fetch = async (url) => ({ ok: true, json: async () => fakeAxfood(String(url)) });
await test('prisjämförelse väljer lägst jämförpris och räknar erbjudanden', async () => {
  const r = await prices.comparePrices(['mjölk']);
  assert.equal(r.rows[0].stores.willys.name, 'Mellanmjölk, Garant');
  assert.equal(r.rows[0].stores.willys.promoPrice, 12.5);
  assert.equal(r.cheapest, 'willys');
  assert.equal(r.totals.willys.sum, 12.5);
});

const envAgent = { ROOM: { idFromName: (x) => x, get: () => ({ fetch: (u, init) => room.fetch(new Request(String(u), init)) }) } };
globalThis.WebSocketPair = class {};
await test('MCP: initialize, tools/list och tools/call', async () => {
  const call = async (body) => (await agent.handleMcp(new Request('https://x/mcp/t', { method: 'POST', body: JSON.stringify(body) }), envAgent, 'h1'));
  const init = await (await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.equal(init.result.serverInfo.name, 'backryds-lista');
  assert.equal((await call({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = await (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.ok(tools.result.tools.some((t) => t.name === 'compare_prices'));
  await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add_items', arguments: { items: [{ name: 'Havregryn', qty: '1' }] } } });
  const list = await (await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_shopping_list', arguments: {} } })).json();
  assert.ok(list.result.structuredContent.items.some((i) => i.name === 'Havregryn' && i.department === 'Pasta, ris & mjöl'));
});

console.log(`\n${passed} tester gick igenom${process.exitCode ? ' – men något fallerade' : ''}.`);
