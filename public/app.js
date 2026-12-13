// Backryds Lista – appen i telefonen (vanilla JS, inga beroenden).
import { CATALOG } from './catalog.js';
import { search, parseQuantity, guessCategory, dueSuggestions, frequentItems, sortForStore } from './logic.js';

const $app = document.getElementById('app');
const $sheet = document.getElementById('sheet-root');
const $toast = document.getElementById('toast');

const S = {
  me: null,
  households: [],
  householdId: null,
  categories: [],
  items: new Map(),
  stores: [],
  orders: {},
  history: new Map(),
  custom: {},
  favorites: [],
  storeId: null,
  query: '',
  ws: null,
  online: false,
  pending: [],
  showChecked: false,
  invite: null,
};

// ---------- hjälpare ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID();
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Fel ' + res.status);
  return data;
}

function toast(text, action) {
  $toast.innerHTML = `<span>${esc(text)}</span>${action ? `<button class="link" id="toast-action">${esc(action.label)}</button>` : ''}`;
  $toast.hidden = false;
  clearTimeout(toast.t);
  if (action) document.getElementById('toast-action').onclick = () => { $toast.hidden = true; action.run(); };
  toast.t = setTimeout(() => { $toast.hidden = true; }, action ? 5000 : 2500);
}

const catMap = () => Object.fromEntries(S.categories.map((c) => [c.key, c]));

// ---------- passkeys ----------
const b64uToBuf = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer;
};
const bufToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function registerPasskey(name) {
  const start = await api('/api/auth/register/start', { body: { name, invite: S.invite } });
  const pk = start.publicKey;
  pk.challenge = b64uToBuf(pk.challenge);
  pk.user.id = b64uToBuf(pk.user.id);
  const cred = await navigator.credentials.create({ publicKey: pk });
  await api('/api/auth/register/finish', {
    body: {
      challengeId: start.challengeId,
      credential: {
        id: cred.id,
        response: {
          clientDataJSON: bufToB64u(cred.response.clientDataJSON),
          attestationObject: bufToB64u(cred.response.attestationObject),
        },
      },
    },
  });
}

async function loginPasskey() {
  const start = await api('/api/auth/login/start', { body: {} });
  const pk = start.publicKey;
  pk.challenge = b64uToBuf(pk.challenge);
  const cred = await navigator.credentials.get({ publicKey: pk });
  await api('/api/auth/login/finish', {
    body: {
      challengeId: start.challengeId,
      invite: S.invite,
      credential: {
        id: cred.id,
        response: {
          clientDataJSON: bufToB64u(cred.response.clientDataJSON),
          authenticatorData: bufToB64u(cred.response.authenticatorData),
          signature: bufToB64u(cred.response.signature),
        },
      },
    },
  });
}

// ---------- start ----------
async function boot() {
  const m = location.hash.match(/join=([\w-]+)/);
  if (m) S.invite = m[1];
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  let me;
  try {
    me = await api('/api/me');
    ls.set('me', me);
  } catch {
    me = ls.get('me', null); // offline: använd senast kända
  }
  if (!me || !me.user) return renderAuth();
  S.me = me.user;
  S.households = me.households || [];

  if (S.invite) {
    try {
      const r = await api('/api/join', { body: { token: S.invite } });
      ls.set('household', r.householdId);
      toast('Du är nu med i hushållet');
      const again = await api('/api/me');
      S.households = again.households;
    } catch (e) { toast(e.message); }
    S.invite = null;
    history.replaceState(null, '', '/');
  }

  if (!S.households.length) return renderCreateHousehold();
  const saved = ls.get('household', null);
  S.householdId = S.households.some((h) => h.id === saved) ? saved : S.households[0].id;
  openHousehold();
}

function renderAuth() {
  let inviteInfo = '';
  $app.innerHTML = `
    <div class="auth">
      <div class="logo">🛒</div>
      <h1>Backryds Lista</h1>
      <p class="muted" id="invite-info">Familjens inköpslista</p>
      <button class="btn primary big" id="login">Logga in med Face ID</button>
      <div class="divider"><span>eller ny här</span></div>
      <input id="name" class="field" placeholder="Ditt förnamn" autocomplete="given-name" maxlength="40">
      <button class="btn big" id="register">Skapa konto</button>
      <p class="muted small" id="auth-msg"></p>
    </div>`;
  const msg = (t) => { document.getElementById('auth-msg').textContent = t; };
  if (S.invite) {
    api('/api/invite/' + S.invite)
      .then((r) => { document.getElementById('invite-info').textContent = `Du är inbjuden till ”${r.household}”`; })
      .catch((e) => msg(e.message));
  }
  document.getElementById('login').onclick = async () => {
    try { msg(''); await loginPasskey(); history.replaceState(null, '', '/'); location.reload(); }
    catch (e) { msg(e.name === 'NotAllowedError' ? 'Avbrutet' : e.message); }
  };
  document.getElementById('register').onclick = async () => {
    const name = document.getElementById('name').value.trim();
    if (!name) return msg('Skriv ditt förnamn först');
    try { msg(''); await registerPasskey(name); history.replaceState(null, '', '/'); location.reload(); }
    catch (e) { msg(e.name === 'NotAllowedError' ? 'Avbrutet' : e.message); }
  };
  return inviteInfo;
}

function renderCreateHousehold() {
  $app.innerHTML = `
    <div class="auth">
      <div class="logo">🏠</div>
      <h1>Hej ${esc(S.me.name)}!</h1>
      <p class="muted">Skapa ert hushåll. Sedan bjuder du in resten av familjen med en länk.</p>
      <input id="hname" class="field" value="Backryds" maxlength="60">
      <button class="btn primary big" id="create">Skapa hushåll</button>
    </div>`;
  document.getElementById('create').onclick = async () => {
    const r = await api('/api/households', { body: { name: document.getElementById('hname').value } });
    ls.set('household', r.id);
    location.reload();
  };
}

// ---------- hushållet & realtid ----------
function cacheKey() { return 'snap:' + S.householdId; }

function openHousehold() {
  const cached = ls.get(cacheKey(), null);
  if (cached) applySnapshot(cached, false);
  S.pending = ls.get('pending:' + S.householdId, []);
  for (const op of S.pending) applyLocal(op);
  S.storeId = ls.get('store:' + S.householdId, null);
  renderMain();
  connect();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!S.ws || S.ws.readyState > 1)) connect();
  });
}

let retry = 1000;
let pingTimer;
function connect() {
  if (S.ws && S.ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/households/${S.householdId}/ws`);
  S.ws = ws;
  ws.onopen = () => {
    S.online = true; retry = 1000; setStatus();
    for (const op of S.pending) ws.send(JSON.stringify(op));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000);
  };
  ws.onmessage = (e) => { if (e.data !== 'pong') onServer(JSON.parse(e.data)); };
  ws.onclose = () => {
    S.online = false; setStatus(); clearInterval(pingTimer);
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

function onServer(msg) {
  switch (msg.type) {
    case 'snapshot':
      applySnapshot(msg, true);
      for (const op of S.pending) applyLocal(op);
      break;
    case 'item': S.items.set(msg.item.id, msg.item); break;
    case 'removed': msg.ids.forEach((id) => S.items.delete(id)); break;
    case 'stores': S.stores = msg.stores; S.orders = msg.orders; break;
    case 'order': S.orders[msg.storeId] = msg.order; break;
    case 'history': if (msg.entry) S.history.set(msg.entry.key, msg.entry); break;
    case 'favorites': S.favorites = msg.favorites || []; break;
    case 'custom': S.custom[msg.key] = msg.category; break;
    case 'ack':
      S.pending = S.pending.filter((p) => p.opId !== msg.opId);
      ls.set('pending:' + S.householdId, S.pending);
      return;
    case 'error':
      S.pending = S.pending.filter((p) => p.opId !== msg.opId);
      ls.set('pending:' + S.householdId, S.pending);
      toast(msg.message);
      break;
    default: return;
  }
  saveCache();
  renderList();
}

function applySnapshot(snap, save) {
  S.categories = snap.categories || S.categories;
  S.items = new Map((snap.items || []).map((i) => [i.id, i]));
  S.stores = snap.stores || [];
  S.orders = snap.orders || {};
  S.history = new Map((snap.history || []).map((h) => [h.key, h]));
  S.custom = snap.custom || {};
  S.favorites = snap.favorites || [];
  if (!S.storeId || !S.stores.some((s) => s.id === S.storeId)) S.storeId = S.stores[0]?.id || null;
  if (save) saveCache();
}

let saveT;
function saveCache() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    ls.set(cacheKey(), {
      categories: S.categories, items: [...S.items.values()], stores: S.stores, orders: S.orders,
      history: [...S.history.values()], custom: S.custom, favorites: S.favorites,
    });
  }, 300);
}

const QUEUED = ['add', 'update', 'check', 'remove', 'clearChecked', 'setCategory', 'favorite', 'addMany'];

function send(op) {
  op.opId = uid();
  applyLocal(op);
  if (QUEUED.includes(op.op)) {
    S.pending.push(op);
    ls.set('pending:' + S.householdId, S.pending);
  }
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(op));
  else if (!QUEUED.includes(op.op)) toast('Ingen anslutning just nu');
  saveCache();
  renderList();
}

// Optimistisk uppdatering så att appen känns direkt även i butiken utan täckning.
function applyLocal(op) {
  const now = Date.now();
  if (op.op === 'add') {
    const existing = [...S.items.values()].find((i) => !i.checked && i.name.toLowerCase() === op.name.toLowerCase() && i.id !== op.id);
    if (existing) { if (op.qty) existing.qty = op.qty; return; }
    S.items.set(op.id, { id: op.id, name: op.name, qty: op.qty || '', note: op.note || '', category: op.category || 'ovrigt',
      checked: 0, added_by: S.me?.name, added_at: now, updated_at: now });
  } else if (op.op === 'update') {
    const it = S.items.get(op.id); if (it) Object.assign(it, op.fields);
  } else if (op.op === 'check') {
    const it = S.items.get(op.id);
    if (it) { it.checked = op.checked ? 1 : 0; it.checked_at = op.checked ? now : null; it.checked_by = op.checked ? S.me?.name : null; }
  } else if (op.op === 'remove') {
    S.items.delete(op.id);
  } else if (op.op === 'clearChecked') {
    for (const [id, it] of S.items) if (it.checked) S.items.delete(id);
  } else if (op.op === 'setCategory') {
    const k = op.name.toLowerCase();
    S.custom[k] = op.category;
    for (const it of S.items.values()) if (it.name.toLowerCase() === k) it.category = op.category;
  } else if (op.op === 'favorite') {
    const k = op.name.toLowerCase();
    S.favorites = S.favorites.filter((f) => f.key !== k);
    if (op.on) S.favorites.push({ name: op.name, key: k, category: op.category || 'ovrigt' });
  } else if (op.op === 'addMany') {
    for (const it of op.items || []) applyLocal({ op: 'add', id: it.id || uid(), name: it.name, qty: it.qty, category: it.category });
  }
}

function setStatus() {
  const el = document.getElementById('status');
  if (el) {
    el.className = 'dot ' + (S.online ? 'on' : 'off');
    el.title = S.online ? 'Ansluten' : 'Offline – ändringar skickas när nätet är tillbaka';
  }
}

// ---------- huvudvy ----------
function currentStore() { return S.stores.find((s) => s.id === S.storeId) || null; }
function household() { return S.households.find((h) => h.id === S.householdId); }

function renderMain() {
  $app.innerHTML = `
    <header class="top">
      <button class="store-btn" id="store-btn"><span class="muted small">Handlar i</span><b><span id="store-name"></span> ▾</b></button>
      <span id="status" class="dot off"></span>
      <button class="icon-btn" id="menu-btn" aria-label="Meny">☰</button>
    </header>
    <div class="addbar">
      <input id="q" class="field search" placeholder="Lägg till vara…" autocomplete="off" autocorrect="off"
        autocapitalize="off" spellcheck="false" enterkeyhint="done">
      <button class="icon-btn clear" id="q-clear" aria-label="Rensa" hidden>✕</button>
      <button class="icon-btn cam" id="cam-btn" aria-label="Fota kyl, skafferi eller vara">📷</button>
      <input type="file" id="cam-input" accept="image/*" capture="environment" hidden>
    </div>
    <div id="results" class="results"></div>
    <main id="list"></main>`;

  const q = document.getElementById('q');
  q.addEventListener('input', () => { S.query = q.value; renderResults(); });
  q.addEventListener('focus', renderResults);
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = document.querySelector('#results [data-add]');
      if (first) first.click();
    }
  });
  document.getElementById('q-clear').onclick = () => { q.value = ''; S.query = ''; renderResults(); q.focus(); };
  document.getElementById('store-btn').onclick = openStorePicker;
  document.getElementById('cam-btn').onclick = openPhoto;
  document.getElementById('cam-input').addEventListener('change', onPhotoChosen);
  document.getElementById('menu-btn').onclick = openMenu;
  document.getElementById('results').addEventListener('click', onResultsClick);
  document.getElementById('list').addEventListener('click', onListClick);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.addbar') && !e.target.closest('#results')) closeResults();
  });
  setStatus();
  renderList();
}

function closeResults() {
  const r = document.getElementById('results');
  if (r && !S.query) r.innerHTML = '';
}

function onList() {
  return new Set([...S.items.values()].filter((i) => !i.checked).map((i) => i.name.toLowerCase()));
}

function renderResults() {
  const box = document.getElementById('results');
  const clear = document.getElementById('q-clear');
  if (!box) return;
  clear.hidden = !S.query;
  const listed = onList();
  const cats = catMap();

  if (!S.query.trim()) {
    if (document.activeElement?.id !== 'q') { box.innerHTML = ''; return; }
    const due = dueSuggestions([...S.history.values()], listed, Date.now()).slice(0, 6);
    const freq = frequentItems([...S.history.values()], listed).slice(0, 12);
    const favs = S.favorites.filter((f) => !listed.has(f.name.toLowerCase()));
    box.innerHTML = `
      ${favs.length ? `<div class="res-head">Favoriter</div><div class="chips">
        ${favs.map((f) => `<button class="chip fav" data-add="${esc(f.name)}" data-cat="${esc(f.category)}">★ ${esc(f.name)}</button>`).join('')}</div>` : ''}
      ${due.length ? `<div class="res-head">Dags att fylla på?</div>
        ${due.map((d) => `<button class="res-row" data-add="${esc(d.name)}" data-cat="${esc(d.category)}">
          <span>${esc(cats[d.category]?.icon || '🛒')} ${esc(d.name)}</span>
          <span class="muted small">var ${Math.round(d.avgDays)}:e dag · ${d.daysSince} d sedan</span></button>`).join('')}` : ''}
      ${freq.length ? `<div class="res-head">Brukar köpas</div><div class="chips">
        ${freq.map((f) => `<button class="chip" data-add="${esc(f.name)}" data-cat="${esc(f.category)}">${esc(f.name)}</button>`).join('')}</div>` : ''}
      ${!due.length && !freq.length && !favs.length ? `<div class="res-head">Skriv några bokstäver, t.ex. ”mj” för mjölk</div>` : ''}`;
    return;
  }

  const { qty, name } = parseQuantity(S.query);
  const hits = search(name, { catalog: CATALOG, history: [...S.history.values()], custom: S.custom }).slice(0, 8);
  const exact = hits.some((h) => h.name.toLowerCase() === name.toLowerCase());
  const guess = guessCategory(name, { catalog: CATALOG, history: [...S.history.values()], custom: S.custom });
  box.innerHTML = `
    ${hits.map((h) => `<button class="res-row" data-add="${esc(h.name)}" data-cat="${esc(h.category)}" data-qty="${esc(qty)}">
      <span>${esc(cats[h.category]?.icon || '🛒')} ${qty ? `<b>${esc(qty)}</b> ` : ''}${esc(h.name)}</span>
      <span class="muted small">${listed.has(h.name.toLowerCase()) ? 'redan på listan' : h.count ? `köpt ${h.count} ggr` : esc(cats[h.category]?.label || '')}</span>
    </button>`).join('')}
    ${!exact && name ? `<button class="res-row new" data-add="${esc(name)}" data-cat="${esc(guess)}" data-qty="${esc(qty)}">
      <span>＋ Lägg till ”${esc(name)}”</span><span class="muted small">${esc(cats[guess]?.label || 'Övrigt')}</span></button>` : ''}`;
}

function onResultsClick(e) {
  const btn = e.target.closest('[data-add]');
  if (!btn) return;
  const name = btn.dataset.add;
  const category = btn.dataset.cat || 'ovrigt';
  send({ op: 'add', id: uid(), name, qty: btn.dataset.qty || '', category });
  if (navigator.vibrate) navigator.vibrate(10);
  const q = document.getElementById('q');
  q.value = ''; S.query = '';
  renderResults();
  if (category === 'ovrigt' && !S.custom[name.toLowerCase()]) {
    q.blur();
    askCategory([name]);
  } else {
    q.focus(); // fortsätt skriva nästa vara direkt
  }
}

// ---------- fråga om avdelning (med AI-förslag) ----------
async function fetchSuggestions(names) {
  try {
    const r = await api(`/api/households/${S.householdId}/categorize`, { body: { names } });
    return r.suggestions || {};
  } catch { return {}; }
}

function askCategory(names) {
  if (!names.length) return;
  if (names.length === 1) return askOne(names[0]);
  return askMany(names);
}

function askOne(name) {
  const cats = S.categories.filter((c) => c.key !== 'ovrigt');
  sheet(`
    <h3>Vilken avdelning?</h3>
    <p class="muted">Var i butiken hittar man <b>${esc(name)}</b>? Appen kommer ihåg det.</p>
    <p class="ai-hint muted small" id="ai-hint">✨ Hämtar förslag…</p>
    <div class="cat-grid">${cats.map((c) => `<button class="cat-pick" data-cat="${c.key}">${c.icon} ${esc(c.label)}</button>`).join('')}</div>
    <div class="actions"><button class="btn" id="cat-skip">Hoppa över</button></div>`, (el) => {
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cat]');
      if (b) { send({ op: 'setCategory', name, category: b.dataset.cat }); closeSheet(); toast(`${name} → ${b.textContent.trim()}`); }
      if (e.target.id === 'cat-skip') closeSheet();
    });
    fetchSuggestions([name]).then((sug) => {
      const hint = el.querySelector('#ai-hint');
      if (!hint) return;
      const k = sug[name];
      const c = S.categories.find((x) => x.key === k && k !== 'ovrigt');
      if (!c) { hint.textContent = ''; return; }
      hint.innerHTML = `✨ Förslag: <button class="chip suggest" data-cat="${c.key}">${c.icon} ${esc(c.label)}</button>`;
      el.querySelector(`.cat-pick[data-cat="${c.key}"]`)?.classList.add('suggested');
    });
  });
}

function askMany(names) {
  const opts = (sel) => S.categories.map((c) => `<option value="${c.key}" ${c.key === sel ? 'selected' : ''}>${c.icon} ${esc(c.label)}</option>`).join('');
  const draw = (el, sug) => {
    el.innerHTML = `
      <h3>Sortera in varor</h3>
      <p class="muted small">${sug ? '✨ AI har föreslagit avdelningar – ändra om något är fel.' : '✨ Hämtar förslag…'}</p>
      ${names.map((n, i) => `<label>${esc(n)}<select class="field" data-i="${i}">${opts(sug?.[n] || 'ovrigt')}</select></label>`).join('')}
      <div class="actions"><button class="btn" id="m-cancel">Avbryt</button><button class="btn primary" id="m-save">Spara</button></div>`;
  };
  sheet('', (el) => {
    draw(el, null);
    const bind = () => {
      el.querySelector('#m-cancel').onclick = closeSheet;
      el.querySelector('#m-save').onclick = () => {
        el.querySelectorAll('select[data-i]').forEach((sel) => {
          if (sel.value !== 'ovrigt') send({ op: 'setCategory', name: names[+sel.dataset.i], category: sel.value });
        });
        closeSheet(); toast('Sparat');
      };
    };
    bind();
    fetchSuggestions(names).then((sug) => { if (el.isConnected) { draw(el, sug); bind(); } });
  });
}

function renderList() {
  const list = document.getElementById('list');
  if (!list) return;
  const storeName = document.getElementById('store-name');
  if (storeName) storeName.textContent = currentStore()?.name || 'Välj butik';

  const cats = catMap();
  const all = [...S.items.values()];
  const open = all.filter((i) => !i.checked);
  const done = all.filter((i) => i.checked).sort((a, b) => (b.checked_at || 0) - (a.checked_at || 0));
  const groups = sortForStore(open, S.orders[S.storeId] || {}, S.categories.map((c) => c.key));

  if (!open.length && !done.length) {
    list.innerHTML = `<div class="empty"><div class="logo">🧺</div><p>Listan är tom.</p>
      <p class="muted small">Skriv i fältet ovan – två bokstäver räcker oftast.</p></div>`;
    return;
  }

  list.innerHTML = `
    ${groups.map((g) => `
      <section class="group">
        <h2>${esc(cats[g.category]?.icon || '')} ${esc(cats[g.category]?.label || g.category)}
          ${g.category === 'ovrigt' ? `<button class="sort-in" data-sortin>Välj avdelning</button>` : ''}</h2>
        ${g.items.map((i) => row(i)).join('')}
      </section>`).join('')}
    ${!open.length ? `<div class="empty small"><p>Allt är i korgen 🎉</p></div>` : ''}
    ${done.length ? `
      <section class="group done">
        <button class="done-head" data-toggle-done>I korgen (${done.length}) ${S.showChecked ? '▴' : '▾'}</button>
        ${S.showChecked ? done.map((i) => row(i)).join('') : ''}
        <button class="btn finish" data-finish>Klar med handlingen – töm korgen</button>
      </section>` : ''}`;
}

function row(i) {
  return `<div class="item ${i.checked ? 'checked' : ''}" data-id="${esc(i.id)}">
    <button class="check" data-check aria-label="${i.checked ? 'Ta tillbaka' : 'Bocka av'}"></button>
    <div class="item-main" data-check>
      <div class="item-name">${i.qty ? `<b>${esc(i.qty)}</b> ` : ''}${esc(i.name)}</div>
      ${i.note ? `<div class="muted small">${esc(i.note)}</div>` : ''}
    </div>
    <span class="who" title="${esc(i.checked ? 'Bockad av ' + (i.checked_by || '') : 'Tillagd av ' + (i.added_by || ''))}">${esc(((i.checked ? i.checked_by : i.added_by) || '').slice(0, 1))}</span>
    <button class="icon-btn more" data-edit aria-label="Ändra">⋯</button>
  </div>`;
}

function onListClick(e) {
  if (e.target.closest('[data-toggle-done]')) { S.showChecked = !S.showChecked; return renderList(); }
  if (e.target.closest('[data-sortin]')) {
    const names = [...S.items.values()].filter((i) => !i.checked && i.category === 'ovrigt').map((i) => i.name);
    return askCategory(names);
  }
  if (e.target.closest('[data-finish]')) {
    send({ op: 'clearChecked' });
    return toast('Korgen tömd – bra handlat!');
  }
  const rowEl = e.target.closest('.item');
  if (!rowEl) return;
  const item = S.items.get(rowEl.dataset.id);
  if (!item) return;
  if (e.target.closest('[data-edit]')) return openEdit(item);
  if (e.target.closest('[data-check]')) {
    const checked = !item.checked;
    send({ op: 'check', id: item.id, checked, storeId: S.storeId });
    if (navigator.vibrate) navigator.vibrate(10);
    if (checked) toast(`${item.name} i korgen`, { label: 'Ångra', run: () => send({ op: 'check', id: item.id, checked: false, storeId: S.storeId }) });
  }
}

// ---------- ark (bottom sheets) ----------
function sheet(html, onMount) {
  $sheet.innerHTML = `<div class="backdrop"></div><div class="sheet" role="dialog">${html}</div>`;
  $sheet.querySelector('.backdrop').onclick = closeSheet;
  onMount?.($sheet.querySelector('.sheet'));
}
function closeSheet() { $sheet.innerHTML = ''; }

const isFav = (name) => S.favorites.some((f) => f.key === name.toLowerCase());

function openEdit(item) {
  sheet(`
    <h3>Ändra vara</h3>
    <label>Namn<input class="field" id="e-name" value="${esc(item.name)}" maxlength="80"></label>
    <div class="row2">
      <label>Antal<input class="field" id="e-qty" value="${esc(item.qty)}" placeholder="t.ex. 2 eller 1 kg" maxlength="20"></label>
      <label>Kategori<select class="field" id="e-cat">${S.categories.map((c) =>
        `<option value="${c.key}" ${c.key === item.category ? 'selected' : ''}>${c.icon} ${esc(c.label)}</option>`).join('')}</select></label>
    </div>
    <label>Anteckning<input class="field" id="e-note" value="${esc(item.note)}" placeholder="t.ex. laktosfri, stor förpackning" maxlength="120"></label>
    <button class="menu-row" id="e-fav">${isFav(item.name) ? '★ Favorit – tryck för att ta bort' : '☆ Gör till favorit'}</button>
    <div class="actions">
      <button class="btn danger" id="e-del">Ta bort</button>
      <button class="btn primary" id="e-save">Spara</button>
    </div>`, (el) => {
    el.querySelector('#e-save').onclick = () => {
      send({ op: 'update', id: item.id, fields: {
        name: el.querySelector('#e-name').value, qty: el.querySelector('#e-qty').value,
        note: el.querySelector('#e-note').value, category: el.querySelector('#e-cat').value,
      } });
      closeSheet();
    };
    el.querySelector('#e-fav').onclick = () => {
      const on = !isFav(item.name);
      send({ op: 'favorite', name: item.name, category: el.querySelector('#e-cat').value, on });
      el.querySelector('#e-fav').textContent = on ? '★ Favorit – tryck för att ta bort' : '☆ Gör till favorit';
    };
    el.querySelector('#e-del').onclick = () => {
      const copy = { ...item };
      send({ op: 'remove', id: item.id });
      closeSheet();
      toast(`${item.name} borttagen`, { label: 'Ångra', run: () => send({ op: 'add', id: copy.id, name: copy.name, qty: copy.qty, note: copy.note, category: copy.category }) });
    };
  });
}

function openStorePicker() {
  sheet(`
    <h3>Var handlar du?</h3>
    <p class="muted small">Listan sorteras i den ordning du brukar gå i butiken. Den lär sig varje gång du bockar av.</p>
    <div class="stores">${S.stores.map((s) => `
      <div class="store-row ${s.id === S.storeId ? 'active' : ''}">
        <button class="store-pick" data-pick="${esc(s.id)}">${s.id === S.storeId ? '✓ ' : ''}${esc(s.name)}</button>
        <button class="icon-btn" data-order="${esc(s.id)}" aria-label="Ordning">↕︎</button>
      </div>`).join('')}</div>
    <div class="row2 add-store">
      <input class="field" id="new-store" placeholder="Ny butik, t.ex. ICA Kvantum Gnista" maxlength="60">
      <button class="btn" id="add-store">Lägg till</button>
    </div>`, (el) => {
    el.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-pick]');
      const ord = e.target.closest('[data-order]');
      if (pick) {
        S.storeId = pick.dataset.pick;
        ls.set('store:' + S.householdId, S.storeId);
        closeSheet(); renderList();
      } else if (ord) {
        openOrder(ord.dataset.order);
      }
    });
    el.querySelector('#add-store').onclick = () => {
      const name = el.querySelector('#new-store').value.trim();
      if (!name) return;
      const id = uid();
      send({ op: 'addStore', id, name });
      S.storeId = id;
      ls.set('store:' + S.householdId, id);
      closeSheet();
    };
  });
}

// Manuell ordning: flytta kategorier upp/ner, eller "gå runt och tryck i ordning".
function openOrder(storeId) {
  const store = S.stores.find((s) => s.id === storeId);
  const scores = S.orders[storeId] || {};
  let order = S.categories.map((c) => c.key).sort((a, b) => (scores[a] ?? 999) - (scores[b] ?? 999));
  const cats = catMap();
  let walk = [];

  const draw = (el) => {
    el.innerHTML = `
      <h3>Ordning i ${esc(store?.name || '')}</h3>
      <p class="muted small">Tryck på avdelningarna i den ordning du går genom butiken, eller flytta med pilarna.</p>
      <ol class="order">${order.map((k, i) => `
        <li class="${walk.includes(k) ? 'walked' : ''}">
          <button class="order-name" data-walk="${k}">${walk.includes(k) ? `<b>${walk.indexOf(k) + 1}.</b> ` : ''}${cats[k]?.icon} ${esc(cats[k]?.label)}</button>
          <button class="icon-btn" data-up="${i}" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="icon-btn" data-down="${i}" ${i === order.length - 1 ? 'disabled' : ''}>↓</button>
        </li>`).join('')}</ol>
      <div class="actions">
        <button class="btn" id="o-cancel">Avbryt</button>
        <button class="btn primary" id="o-save">Spara ordning</button>
      </div>`;
  };

  sheet('', (el) => {
    draw(el);
    el.addEventListener('click', (e) => {
      const up = e.target.closest('[data-up]');
      const down = e.target.closest('[data-down]');
      const w = e.target.closest('[data-walk]');
      if (up) { const i = +up.dataset.up; [order[i - 1], order[i]] = [order[i], order[i - 1]]; }
      else if (down) { const i = +down.dataset.down; [order[i + 1], order[i]] = [order[i], order[i + 1]]; }
      else if (w) {
        const k = w.dataset.walk;
        walk = walk.includes(k) ? walk.filter((x) => x !== k) : [...walk, k];
        order = [...walk, ...order.filter((x) => !walk.includes(x))];
      } else if (e.target.id === 'o-cancel') return closeSheet();
      else if (e.target.id === 'o-save') {
        send({ op: 'setOrder', storeId, categories: order });
        closeSheet(); toast('Ordningen sparad');
        return;
      } else return;
      draw(el);
    });
  });
}

function openMenu() {
  const hh = household();
  sheet(`
    <h3>${esc(hh?.name || 'Hushåll')}</h3>
    <p class="muted small">Inloggad som ${esc(S.me.name)}</p>
    <button class="menu-row" id="m-invite">👨‍👩‍👧 Bjud in familjen</button>
    <button class="menu-row" id="m-members">👥 Vilka är med?</button>
    <button class="menu-row" id="m-stores">🏪 Butiker och gångordning</button>
    <button class="menu-row" id="m-prices">💰 Jämför priser (Willys, Hemköp)</button>
    <button class="menu-row" id="m-photo">📷 Fota kyl, frys eller skafferi</button>
    <button class="menu-row" id="m-agent">🤖 Låt en AI-agent handla (Claude)</button>
    ${S.households.length > 1 ? `<button class="menu-row" id="m-switch">🔁 Byt hushåll</button>` : ''}
    <button class="menu-row" id="m-newhh">➕ Skapa ett till hushåll (t.ex. stugan)</button>
    <button class="menu-row" id="m-passkey">🔑 Lägg till en extra inloggningsnyckel</button>
    <button class="menu-row danger" id="m-logout">Logga ut</button>
    <p class="muted small center">Tips: lägg appen på hemskärmen via Dela → Lägg till på hemskärmen.</p>`, (el) => {
    el.querySelector('#m-invite').onclick = async () => {
      try {
        const r = await api(`/api/households/${S.householdId}/invite`, { body: {} });
        const text = `Gå med i vår inköpslista: ${r.url}`;
        if (navigator.share) await navigator.share({ title: 'Backryds Lista', text, url: r.url }).catch(() => {});
        else { await navigator.clipboard.writeText(r.url); toast('Länken är kopierad'); }
        sheet(`<h3>Inbjudan</h3><p class="muted small">Gäller i ${r.days} dagar. Den som öppnar länken skapar ett konto med Face ID och kommer direkt in i listan.</p>
          <input class="field" readonly value="${esc(r.url)}" onclick="this.select()">
          <div class="actions"><button class="btn primary" onclick="document.getElementById('sheet-root').innerHTML=''">Klar</button></div>`);
      } catch (e) { toast(e.message); }
    };
    el.querySelector('#m-members').onclick = async () => {
      const r = await api(`/api/households/${S.householdId}/members`);
      sheet(`<h3>Med i ${esc(hh?.name)}</h3>${r.members.map((m) => `<div class="menu-row">${esc(m.name)} <span class="muted small">${m.role === 'owner' ? 'skapade hushållet' : ''}</span></div>`).join('')}`);
    };
    el.querySelector('#m-stores').onclick = openStorePicker;
    el.querySelector('#m-prices').onclick = openPrices;
    el.querySelector('#m-photo').onclick = openPhoto;
    el.querySelector('#m-agent').onclick = openAgent;
    el.querySelector('#m-switch')?.addEventListener('click', () => {
      sheet(`<h3>Byt hushåll</h3>${S.households.map((h) => `<button class="menu-row" data-hh="${esc(h.id)}">${h.id === S.householdId ? '✓ ' : ''}${esc(h.name)}</button>`).join('')}`, (s) => {
        s.addEventListener('click', (e) => {
          const b = e.target.closest('[data-hh]');
          if (b) { ls.set('household', b.dataset.hh); location.reload(); }
        });
      });
    });
    el.querySelector('#m-newhh').onclick = () => {
      sheet(`<h3>Nytt hushåll</h3><input class="field" id="nh" placeholder="t.ex. Stugan" maxlength="60">
        <div class="actions"><button class="btn primary" id="nh-ok">Skapa</button></div>`, (s) => {
        s.querySelector('#nh-ok').onclick = async () => {
          const r = await api('/api/households', { body: { name: s.querySelector('#nh').value } });
          ls.set('household', r.id); location.reload();
        };
      });
    };
    el.querySelector('#m-passkey').onclick = async () => {
      try { await registerPasskey(S.me.name); toast('Ny nyckel sparad'); closeSheet(); }
      catch (e) { toast(e.name === 'NotAllowedError' ? 'Avbrutet' : e.message); }
    };
    el.querySelector('#m-logout').onclick = async () => {
      await api('/api/auth/logout', { body: {} }).catch(() => {});
      ls.del('me');
      location.reload();
    };
  });
}

// ---------- foto av kyl/skafferi/vara ----------
let photoMode = 'kyl';
function openPhoto() {
  sheet(`
    <h3>Vad vill du fota?</h3>
    <p class="muted small">AI tittar på bilden och föreslår vad som saknas. Inget läggs till utan att du väljer det. Bilden sparas inte.</p>
    <button class="menu-row" data-mode="kyl">🧊 Kylskåpet</button>
    <button class="menu-row" data-mode="frys">❄️ Frysen</button>
    <button class="menu-row" data-mode="skafferi">🥫 Skafferiet</button>
    <button class="menu-row" data-mode="vara">📦 En vara som tagit slut</button>`, (el) => {
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      photoMode = b.dataset.mode;
      closeSheet();
      const input = document.getElementById('cam-input');
      input.value = '';
      input.click();
    });
  });
}

function downscale(file, max = 1024) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => reject(new Error('Kunde inte läsa bilden'));
    img.src = URL.createObjectURL(file);
  });
}

async function onPhotoChosen(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  sheet(`<h3>Tittar på bilden…</h3><p class="muted">✨ Det tar några sekunder.</p><div class="spinner"></div>`);
  try {
    const image = await downscale(file);
    const usual = [...S.history.values()].filter((h) => h.count >= 2).slice(0, 40).map((h) => h.name);
    const r = await api(`/api/households/${S.householdId}/photo`, { body: { image, mode: photoMode, usual } });
    showPhotoResult(r);
  } catch (err) {
    sheet(`<h3>Det gick inte</h3><p class="muted">${esc(err.message)}</p><div class="actions"><button class="btn primary" id="p-ok">Ok</button></div>`,
      (el) => { el.querySelector('#p-ok').onclick = closeSheet; });
  }
}

function showPhotoResult(r) {
  const listed = onList();
  const ctx = { catalog: CATALOG, history: [...S.history.values()], custom: S.custom };
  const missing = r.missing.filter((n) => !listed.has(n.toLowerCase()));
  sheet(`
    <h3>${photoMode === 'vara' ? 'Lägga till?' : 'Det här verkar saknas'}</h3>
    ${missing.length ? missing.map((n, i) => `<label class="pick"><input type="checkbox" data-i="${i}" checked> ${esc(n)}</label>`).join('')
      : '<p class="muted">Inget verkar saknas. Snyggt!</p>'}
    ${r.found.length ? `<details class="found"><summary class="muted small">Det här syns på bilden (${r.found.length})</summary>
      <p class="small">${r.found.map((f) => esc(f.name) + (f.amount && f.amount !== 'okänt' ? ` (${esc(f.amount)})` : '')).join(', ')}</p></details>` : ''}
    <div class="actions"><button class="btn" id="p-cancel">Stäng</button>
      ${missing.length ? '<button class="btn primary" id="p-add">Lägg till valda</button>' : ''}</div>`, (el) => {
    el.querySelector('#p-cancel').onclick = closeSheet;
    el.querySelector('#p-add')?.addEventListener('click', () => {
      const chosen = [...el.querySelectorAll('input[data-i]:checked')].map((c) => missing[+c.dataset.i]);
      const items = chosen.map((name) => ({ id: uid(), name: name.charAt(0).toUpperCase() + name.slice(1), category: guessCategory(name, ctx) }));
      if (items.length) send({ op: 'addMany', items });
      closeSheet();
      toast(`${items.length} varor tillagda`);
      const unknown = items.filter((i) => i.category === 'ovrigt').map((i) => i.name);
      if (unknown.length) setTimeout(() => askCategory(unknown), 400);
    });
  });
}

// ---------- prisjämförelse ----------
const kr = (n) => (n == null ? '–' : n.toFixed(2).replace('.', ',') + ' kr');

async function openPrices() {
  const names = [...S.items.values()].filter((i) => !i.checked).map((i) => i.name);
  if (!names.length) return toast('Listan är tom');
  sheet(`<h3>Jämför priser…</h3><p class="muted">Söker ${names.length} varor hos Willys och Hemköp.</p><div class="spinner"></div>`);
  try {
    const r = await api(`/api/households/${S.householdId}/prices`, { body: { queries: names.slice(0, 20) } });
    const t = r.totals;
    const best = r.cheapest ? t[r.cheapest] : null;
    const other = r.cheapest ? Object.entries(t).find(([k]) => k !== r.cheapest)?.[1] : null;
    const cell = (p) => p?.price != null
      ? `<a href="${esc(p.link)}" target="_blank" rel="noopener"><b>${kr(p.promoPrice ?? p.price)}</b></a>
         <div class="muted tiny">${esc(p.name)}${p.size ? ' · ' + esc(p.size) : ''}${p.compare ? ' · ' + esc(p.compare) : ''}</div>
         ${p.promo ? `<div class="promo tiny">🏷️ ${esc(p.promo)}</div>` : ''}`
      : `<a class="muted tiny" href="${esc(p?.link || '#')}" target="_blank" rel="noopener">${esc(p?.error || 'saknas')}</a>`;
    sheet(`
      <h3>Priser</h3>
      ${best ? `<div class="verdict">✅ <b>${esc(best.label)}</b> blir billigast: ${kr(best.sum)}${other ? ` (${esc(other.label)} ${kr(other.sum)}, du sparar ${kr(other.sum - best.sum)})` : ''}</div>`
        : `<p class="muted small">Alla varor hittades inte i båda butikerna, så ingen totalsumma kan jämföras rättvist.</p>`}
      <p class="muted tiny">Appen väljer lägst jämförpris bland de första träffarna. Kontrollera att det är rätt vara innan du handlar.</p>
      <table class="prices"><tr><th>Vara</th><th>Willys</th><th>Hemköp</th></tr>
        ${r.rows.map((row) => `<tr><td><b>${esc(row.query)}</b>
          <div class="tiny"><a href="${esc(row.links.coop)}" target="_blank" rel="noopener">Coop</a> · <a href="${esc(row.links.ica)}" target="_blank" rel="noopener">ICA</a></div></td>
          <td>${cell(row.stores.willys)}</td><td>${cell(row.stores.hemkop)}</td></tr>`).join('')}
        <tr class="sum"><td>Summa</td><td>${kr(t.willys?.sum)} <span class="tiny muted">(${t.willys?.found}/${t.willys?.of})</span></td>
          <td>${kr(t.hemkop?.sum)} <span class="tiny muted">(${t.hemkop?.found}/${t.hemkop?.of})</span></td></tr>
      </table>
      <div class="actions"><button class="btn" id="pr-agent">🤖 Låt AI-agenten handla</button><button class="btn primary" id="pr-ok">Klar</button></div>`, (el) => {
      el.querySelector('#pr-ok').onclick = closeSheet;
      el.querySelector('#pr-agent').onclick = openAgent;
    });
  } catch (err) {
    sheet(`<h3>Det gick inte</h3><p class="muted">${esc(err.message)}</p>`);
  }
}

// ---------- AI-agent (Claude via MCP) ----------
async function openAgent() {
  const st = await api(`/api/households/${S.householdId}/agent`).catch(() => ({ active: 0 }));
  sheet(`
    <h3>🤖 AI-agent som handlar</h3>
    <p class="muted small">Koppla Claude till listan. Sedan kan du skriva till exempel <i>”Jämför priserna på vår lista och lägg det billigaste i min Willys-varukorg”</i>.
      Claude hämtar listan, jämför priser och erbjudanden, stämmer av med dig och fyller varukorgen i din webbläsare. Betalningen gör du alltid själv.</p>
    <ol class="steps small">
      <li>Tryck <b>Skapa agentnyckel</b> och kopiera adressen.</li>
      <li>I Claude: Inställningar → Kopplingar → Lägg till egen koppling. Klistra in adressen.</li>
      <li>För att fylla varukorgen behöver Claude i Chrome vara igång på datorn där du är inloggad på Willys.</li>
    </ol>
    <div id="agent-out"></div>
    <div class="actions">
      ${st.active ? `<button class="btn danger" id="ag-revoke">Återkalla (${st.active})</button>` : ''}
      <button class="btn primary" id="ag-new">Skapa agentnyckel</button>
    </div>`, (el) => {
    el.querySelector('#ag-new').onclick = async () => {
      const r = await api(`/api/households/${S.householdId}/agent`, { body: {} });
      el.querySelector('#agent-out').innerHTML = `
        <label>Adress till Claude (MCP)<input class="field" readonly value="${esc(r.mcpUrl)}" onclick="this.select()"></label>
        <p class="muted tiny">Håll adressen hemlig: den ger tillgång till listan. Du kan återkalla den här.</p>`;
      try { await navigator.clipboard.writeText(r.mcpUrl); toast('Adressen är kopierad'); } catch {}
    };
    el.querySelector('#ag-revoke')?.addEventListener('click', async () => {
      await api(`/api/households/${S.householdId}/agent`, { method: 'DELETE' });
      closeSheet(); toast('Agentnycklar återkallade');
    });
  });
}

boot();
