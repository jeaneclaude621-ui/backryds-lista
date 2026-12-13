// HouseholdRoom – en Durable Object per hushåll.
// Håller inköpslistan, köphistoriken, butikerna och den inlärda gångordningen
// i sin egen SQLite. Alla telefoner i hushållet är anslutna via WebSocket
// (hibernation-API:t, så den kostar inget när ingen använder appen).

import { DurableObject } from 'cloudflare:workers';
import { CATEGORIES, DEFAULT_ORDER } from './categories.js';
import { applyTripOrder, TRIP_GAP_MS } from './ordering.js';
import { CATALOG } from '../public/catalog.js';
import { guessCategory } from '../public/logic.js';

const CHECKED_TTL_MS = 24 * 3600_000; // avbockade varor städas bort efter ett dygn

export class HouseholdRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    // Svara på "ping" utan att väcka objektet.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        qty TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT 'ovrigt',
        checked INTEGER NOT NULL DEFAULT 0,
        checked_at INTEGER,
        checked_by TEXT,
        purchase_id INTEGER,
        added_by TEXT,
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS purchases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        category TEXT NOT NULL,
        store_id TEXT,
        user_name TEXT,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_purchases_key ON purchases(name_key, ts);
      CREATE TABLE IF NOT EXISTS stores (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS store_order (
        store_id TEXT NOT NULL,
        category TEXT NOT NULL,
        score REAL NOT NULL,
        PRIMARY KEY (store_id, category)
      );
      CREATE TABLE IF NOT EXISTS trips (
        store_id TEXT PRIMARY KEY,
        last_ts INTEGER NOT NULL,
        seen TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS custom_categories (
        name_key TEXT PRIMARY KEY,
        category TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS favorites (
        name_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        added_at INTEGER NOT NULL
      );
    `);
  }

  // ---------- WebSocket ----------
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/internal/snapshot') {
      return Response.json(this.snapshot({}));
    }
    if (url.pathname === '/internal/op' && request.method === 'POST') {
      const { op, user } = await request.json();
      try {
        const out = this.handle(op, user || { name: 'AI-agent' });
        for (const m of out) this.broadcast(m);
        return Response.json({ ok: true, changes: out.length });
      } catch (err) {
        return Response.json({ ok: false, error: String(err.message || err) }, { status: 400 });
      }
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('WebSocket krävs', { status: 426 });
    }
    const user = {
      id: request.headers.get('X-User-Id'),
      name: decodeURIComponent(request.headers.get('X-User-Name') || ''),
    };
    const defaultStore = decodeURIComponent(request.headers.get('X-Default-Store') || '');
    this.ensureDefaultStore(defaultStore);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(user);
    server.send(JSON.stringify(this.snapshot(user)));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (message === 'ping') return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const user = ws.deserializeAttachment() || {};
    try {
      const out = this.handle(msg, user);
      for (const m of out) this.broadcast(m);
      if (msg.opId) ws.send(JSON.stringify({ type: 'ack', opId: msg.opId }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', opId: msg.opId, message: String(err.message || err) }));
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code, 'hej då'); } catch {}
  }

  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch {}
    }
  }

  // ---------- logik (separat från WebSocket så att den går att testa) ----------
  handle(msg, user, ts = Date.now()) {
    switch (msg.op) {
      case 'add': return this.opAdd(msg, user, ts);
      case 'update': return this.opUpdate(msg, ts);
      case 'check': return this.opCheck(msg, user, ts);
      case 'remove': return this.opRemove(msg);
      case 'clearChecked': return this.opClearChecked();
      case 'addStore': return this.opAddStore(msg, ts);
      case 'renameStore': return this.opRenameStore(msg);
      case 'removeStore': return this.opRemoveStore(msg);
      case 'setOrder': return this.opSetOrder(msg);
      case 'setCategory': return this.opSetCategory(msg, ts);
      case 'favorite': return this.opFavorite(msg, ts);
      case 'addMany': return this.opAddMany(msg, user, ts);
      case 'checkByName': return this.opCheckByName(msg, user, ts);
      case 'snapshot': return [];
      default: throw new Error('Okänd åtgärd: ' + msg.op);
    }
  }

  ensureDefaultStore(name) {
    const any = this.sql.exec('SELECT id FROM stores LIMIT 1').toArray();
    if (any.length === 0 && name) {
      this.insertStore(crypto.randomUUID(), name, Date.now());
    }
  }

  insertStore(id, name, ts) {
    this.sql.exec('INSERT OR IGNORE INTO stores (id, name, created_at) VALUES (?, ?, ?)', id, name, ts);
    DEFAULT_ORDER.forEach((cat, i) => {
      this.sql.exec('INSERT OR IGNORE INTO store_order (store_id, category, score) VALUES (?, ?, ?)', id, cat, i * 10);
    });
  }

  getItem(id) {
    return this.sql.exec('SELECT * FROM items WHERE id = ?', id).toArray()[0] || null;
  }

  opAdd(msg, user, ts) {
    const name = clean(msg.name, 80);
    if (!name) throw new Error('Varan saknar namn');
    const id = clean(msg.id, 64) || crypto.randomUUID();
    const category = validCategory(msg.category) || this.categoryFor(name);
    if (msg.category && validCategory(msg.category)) {
      this.sql.exec('INSERT OR REPLACE INTO custom_categories (name_key, category) VALUES (?, ?)', key(name), msg.category);
    }
    // Finns samma vara redan oavbockad? Slå ihop i stället för dubbletter.
    // (SQLites lower() klarar inte å/ä/ö, så jämför i JS.)
    const dup = this.sql.exec('SELECT * FROM items WHERE checked = 0 AND id != ?', id)
      .toArray().find((r) => key(r.name) === key(name));
    if (dup) {
      const qty = clean(msg.qty, 20);
      if (qty) {
        this.sql.exec('UPDATE items SET qty = ?, updated_at = ? WHERE id = ?', qty, ts, dup.id);
      }
      return [{ type: 'item', item: this.getItem(dup.id) }];
    }
    this.sql.exec(
      `INSERT INTO items (id, name, qty, note, category, checked, added_by, added_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, qty = excluded.qty, note = excluded.note,
         category = excluded.category, updated_at = excluded.updated_at`,
      id, name, clean(msg.qty, 20), clean(msg.note, 120), category, user.name || null, ts, ts
    );
    return [{ type: 'item', item: this.getItem(id) }];
  }

  opUpdate(msg, ts) {
    const item = this.getItem(msg.id);
    if (!item) return [];
    const f = msg.fields || {};
    const name = f.name !== undefined ? clean(f.name, 80) || item.name : item.name;
    const qty = f.qty !== undefined ? clean(f.qty, 20) : item.qty;
    const note = f.note !== undefined ? clean(f.note, 120) : item.note;
    const category = f.category !== undefined ? validCategory(f.category) || item.category : item.category;
    if (f.category !== undefined && validCategory(f.category)) {
      this.sql.exec('INSERT OR REPLACE INTO custom_categories (name_key, category) VALUES (?, ?)', key(name), category);
    }
    this.sql.exec('UPDATE items SET name = ?, qty = ?, note = ?, category = ?, updated_at = ? WHERE id = ?',
      name, qty, note, category, ts, item.id);
    return [{ type: 'item', item: this.getItem(item.id) }];
  }

  opCheck(msg, user, ts) {
    const item = this.getItem(msg.id);
    if (!item) return [];
    const out = [];
    if (msg.checked && !item.checked) {
      const storeId = this.storeExists(msg.storeId) ? msg.storeId : null;
      const purchaseId = this.sql.exec(
        `INSERT INTO purchases (name, name_key, category, store_id, user_name, ts) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        item.name, key(item.name), item.category, storeId, user.name || null, ts
      ).toArray()[0].id;
      this.sql.exec('UPDATE items SET checked = 1, checked_at = ?, checked_by = ?, purchase_id = ?, updated_at = ? WHERE id = ?',
        ts, user.name || null, purchaseId, ts, item.id);
      if (storeId) {
        const order = this.learnOrder(storeId, item.category, ts);
        if (order) out.push({ type: 'order', storeId, order });
      }
    } else if (!msg.checked && item.checked) {
      if (item.purchase_id) this.sql.exec('DELETE FROM purchases WHERE id = ?', item.purchase_id);
      this.sql.exec('UPDATE items SET checked = 0, checked_at = NULL, checked_by = NULL, purchase_id = NULL, updated_at = ? WHERE id = ?',
        ts, item.id);
      // Ångrad avbockning ska inte räknas in i gångordningen för den här rundan.
      this.forgetInTrip(item.category);
    }
    out.unshift({ type: 'item', item: this.getItem(item.id) });
    out.push({ type: 'history', entry: this.historyFor(item.name) });
    return out;
  }

  opRemove(msg) {
    this.sql.exec('DELETE FROM items WHERE id = ?', msg.id);
    return [{ type: 'removed', ids: [msg.id] }];
  }

  opClearChecked() {
    const ids = this.sql.exec('SELECT id FROM items WHERE checked = 1').toArray().map((r) => r.id);
    this.sql.exec('DELETE FROM items WHERE checked = 1');
    // Ny handlingsrunda nästa gång.
    this.sql.exec('DELETE FROM trips');
    return ids.length ? [{ type: 'removed', ids }] : [];
  }

  storeExists(id) {
    return !!id && this.sql.exec('SELECT 1 AS x FROM stores WHERE id = ?', id).toArray().length > 0;
  }

  opAddStore(msg, ts) {
    const name = clean(msg.name, 60);
    if (!name) throw new Error('Butiken saknar namn');
    this.insertStore(clean(msg.id, 64) || crypto.randomUUID(), name, ts);
    return [this.storesMessage()];
  }

  opRenameStore(msg) {
    const name = clean(msg.name, 60);
    if (name) this.sql.exec('UPDATE stores SET name = ? WHERE id = ?', name, msg.id);
    return [this.storesMessage()];
  }

  opRemoveStore(msg) {
    this.sql.exec('DELETE FROM stores WHERE id = ?', msg.id);
    this.sql.exec('DELETE FROM store_order WHERE store_id = ?', msg.id);
    this.sql.exec('DELETE FROM trips WHERE store_id = ?', msg.id);
    return [this.storesMessage()];
  }

  // Användaren (eller AI-förslaget som användaren godkänt) säger vilken avdelning en vara hör till.
  opSetCategory(msg, ts) {
    const name = clean(msg.name, 80);
    const category = validCategory(msg.category);
    if (!name || !category) throw new Error('Okänd avdelning');
    this.sql.exec('INSERT OR REPLACE INTO custom_categories (name_key, category) VALUES (?, ?)', key(name), category);
    const out = [];
    for (const it of this.sql.exec('SELECT * FROM items').toArray()) {
      if (key(it.name) === key(name) && it.category !== category) {
        this.sql.exec('UPDATE items SET category = ?, updated_at = ? WHERE id = ?', category, ts, it.id);
        out.push({ type: 'item', item: this.getItem(it.id) });
      }
    }
    this.sql.exec('UPDATE favorites SET category = ? WHERE name_key = ?', category, key(name));
    out.push({ type: 'custom', key: key(name), category });
    out.push(this.favoritesMessage());
    return out;
  }

  opFavorite(msg, ts) {
    const name = clean(msg.name, 80);
    if (!name) return [];
    if (msg.on) {
      const category = validCategory(msg.category) || this.categoryFor(name);
      this.sql.exec('INSERT OR REPLACE INTO favorites (name_key, name, category, added_at) VALUES (?, ?, ?, ?)', key(name), name, category, ts);
    } else {
      this.sql.exec('DELETE FROM favorites WHERE name_key = ?', key(name));
    }
    return [this.favoritesMessage()];
  }

  favoritesMessage() {
    return { type: 'favorites', favorites: this.sql.exec('SELECT name, name_key AS key, category FROM favorites ORDER BY name').toArray() };
  }

  // Flera varor på en gång (från foto eller AI-agent).
  opAddMany(msg, user, ts) {
    const out = [];
    for (const it of (msg.items || []).slice(0, 60)) {
      if (!it || !clean(it.name, 80)) continue;
      out.push(...this.opAdd({ id: crypto.randomUUID(), name: it.name, qty: it.qty, note: it.note, category: it.category }, user, ts));
    }
    return out;
  }

  // Bocka av via namn (AI-agenten känner inte till id:n).
  opCheckByName(msg, user, ts) {
    const out = [];
    const open = this.sql.exec('SELECT * FROM items WHERE checked = 0').toArray();
    for (const name of msg.names || []) {
      const it = open.find((r) => key(r.name) === key(name));
      if (it) out.push(...this.opCheck({ id: it.id, checked: true, storeId: msg.storeId }, user, ts));
    }
    return out;
  }

  // Manuell ordning ("gå runt en gång och tryck i ordning").
  opSetOrder(msg) {
    if (!this.storeExists(msg.storeId)) throw new Error('Okänd butik');
    const given = (msg.categories || []).filter(validCategory);
    const rest = DEFAULT_ORDER.filter((c) => !given.includes(c));
    [...given, ...rest].forEach((cat, i) => {
      this.sql.exec('INSERT OR REPLACE INTO store_order (store_id, category, score) VALUES (?, ?, ?)', msg.storeId, cat, i * 10);
    });
    this.sql.exec('DELETE FROM trips WHERE store_id = ?', msg.storeId);
    return [{ type: 'order', storeId: msg.storeId, order: this.orderFor(msg.storeId) }];
  }

  // ---------- inlärning av gångordning ----------
  learnOrder(storeId, category, ts) {
    const trip = this.sql.exec('SELECT * FROM trips WHERE store_id = ?', storeId).toArray()[0];
    let seen = [];
    if (trip && ts - trip.last_ts < TRIP_GAP_MS) seen = JSON.parse(trip.seen);
    let changed = false;
    if (!seen.includes(category)) {
      seen.push(category);
      if (seen.length >= 2) {
        const scores = this.orderFor(storeId);
        const updated = applyTripOrder(scores, seen);
        for (const [cat, score] of Object.entries(updated)) {
          if (score !== scores[cat]) {
            this.sql.exec('INSERT OR REPLACE INTO store_order (store_id, category, score) VALUES (?, ?, ?)', storeId, cat, score);
            changed = true;
          }
        }
      }
    }
    this.sql.exec('INSERT OR REPLACE INTO trips (store_id, last_ts, seen) VALUES (?, ?, ?)', storeId, ts, JSON.stringify(seen));
    return changed ? this.orderFor(storeId) : null;
  }

  forgetInTrip(category) {
    const stillChecked = this.sql.exec('SELECT 1 AS x FROM items WHERE checked = 1 AND category = ?', category).toArray().length > 0;
    if (stillChecked) return;
    for (const trip of this.sql.exec('SELECT * FROM trips').toArray()) {
      const seen = JSON.parse(trip.seen).filter((c) => c !== category);
      this.sql.exec('UPDATE trips SET seen = ? WHERE store_id = ?', JSON.stringify(seen), trip.store_id);
    }
  }

  orderFor(storeId) {
    const order = {};
    for (const r of this.sql.exec('SELECT category, score FROM store_order WHERE store_id = ?', storeId)) {
      order[r.category] = r.score;
    }
    return order;
  }

  // ---------- historik & kategorier ----------
  categoryFor(name) {
    const r = this.sql.exec('SELECT category FROM custom_categories WHERE name_key = ?', key(name)).toArray()[0];
    if (r) return r.category;
    const h = this.sql.exec('SELECT category FROM purchases WHERE name_key = ? ORDER BY ts DESC LIMIT 1', key(name)).toArray()[0];
    if (h) return h.category;
    return guessCategory(name, { catalog: CATALOG, history: [], custom: {} });
  }

  historyFor(name) {
    const r = this.sql.exec(
      `SELECT max(name) AS name, name_key, count(*) AS count, max(ts) AS last, min(ts) AS first, max(category) AS category
       FROM purchases WHERE name_key = ? GROUP BY name_key`, key(name)
    ).toArray()[0];
    return r ? toHistory(r) : { name, key: key(name), count: 0 };
  }

  history() {
    return this.sql.exec(
      `SELECT max(name) AS name, name_key, count(*) AS count, max(ts) AS last, min(ts) AS first, max(category) AS category
       FROM purchases GROUP BY name_key ORDER BY count DESC LIMIT 600`
    ).toArray().map(toHistory);
  }

  storesMessage() {
    const stores = this.sql.exec('SELECT id, name FROM stores ORDER BY created_at').toArray();
    const orders = {};
    for (const s of stores) orders[s.id] = this.orderFor(s.id);
    return { type: 'stores', stores, orders };
  }

  snapshot(user) {
    this.sql.exec('DELETE FROM items WHERE checked = 1 AND checked_at < ?', Date.now() - CHECKED_TTL_MS);
    const items = this.sql.exec('SELECT * FROM items ORDER BY added_at').toArray();
    const custom = {};
    for (const r of this.sql.exec('SELECT name_key, category FROM custom_categories')) custom[r.name_key] = r.category;
    const { stores, orders } = this.storesMessage();
    return {
      type: 'snapshot',
      me: user,
      categories: CATEGORIES,
      items,
      stores,
      orders,
      history: this.history(),
      custom,
      favorites: this.favoritesMessage().favorites,
    };
  }
}

function toHistory(r) {
  const avgDays = r.count >= 2 ? (r.last - r.first) / (r.count - 1) / 86400_000 : null;
  return { name: r.name, key: r.name_key, count: r.count, last: r.last, avgDays, category: r.category };
}

function key(name) {
  return String(name || '').trim().toLowerCase();
}

function clean(v, max) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validCategory(c) {
  return CATEGORIES.some((x) => x.key === c) ? c : null;
}
