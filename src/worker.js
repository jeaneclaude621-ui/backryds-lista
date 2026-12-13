// Backryds Lista – Cloudflare Worker
// API för inloggning (passkeys), hushåll och inbjudningar.
// Listan i realtid hanteras av HouseholdRoom (en Durable Object per hushåll).

import {
  b64urlEncode,
  randomB64url,
  sha256,
  verifyRegistration,
  verifyAuthentication,
} from './webauthn.js';

import { suggestCategories, analyzePhoto } from './ai.js';
import { comparePrices } from './prices.js';
import { handleMcp, runTool } from './agent.js';

export { HouseholdRoom } from './room.js';

const SESSION_COOKIE = 'bl_session';
const SESSION_DAYS = 180;
const CHALLENGE_MINUTES = 5;
const INVITE_DAYS = 7;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/mcp/')) {
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Något gick fel: ' + (err.message || err) }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function body(request) {
  try { return await request.json(); } catch { return {}; }
}

function now() { return Date.now(); }
function newId() { return crypto.randomUUID(); }

function rpInfo(url) {
  return { rpId: url.hostname, origin: url.origin };
}

// ---------- sessioner ----------
async function hashToken(token) {
  return b64urlEncode(await sha256(token));
}

function readCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

async function createSession(env, userId, url) {
  const token = randomB64url(32);
  const expires = now() + SESSION_DAYS * 86400_000;
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await hashToken(token), userId, expires).run();
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;
}

async function currentUser(request, env) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(await hashToken(token), now()).first();
  return row || null;
}

async function requireUser(request, env) {
  const user = await currentUser(request, env);
  if (!user) throw new HttpError(401, 'Inte inloggad');
  return user;
}

async function requireMember(env, householdId, userId) {
  const row = await env.DB.prepare('SELECT role FROM members WHERE household_id = ? AND user_id = ?')
    .bind(householdId, userId).first();
  if (!row) throw new HttpError(403, 'Du är inte med i det här hushållet');
  return row.role;
}

async function householdForToken(env, token) {
  const row = await env.DB.prepare('SELECT household_id FROM agent_tokens WHERE token_hash = ?').bind(await hashToken(token)).first();
  if (!row) throw new HttpError(401, 'Ogiltig eller återkallad agentnyckel');
  return row.household_id;
}

// ---------- utmaningar ----------
async function saveChallenge(env, data) {
  const id = newId();
  const challenge = randomB64url(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM challenges WHERE expires_at < ?').bind(now()),
    env.DB.prepare('INSERT INTO challenges (id, challenge, data, expires_at) VALUES (?, ?, ?, ?)')
      .bind(id, challenge, JSON.stringify(data || {}), now() + CHALLENGE_MINUTES * 60_000),
  ]);
  return { id, challenge };
}

async function takeChallenge(env, id) {
  const row = await env.DB.prepare('SELECT * FROM challenges WHERE id = ?').bind(id || '').first();
  if (!row) throw new HttpError(400, 'Inloggningen tog för lång tid, försök igen');
  await env.DB.prepare('DELETE FROM challenges WHERE id = ?').bind(id).run();
  if (row.expires_at < now()) throw new HttpError(400, 'Inloggningen tog för lång tid, försök igen');
  return { challenge: row.challenge, data: JSON.parse(row.data || '{}') };
}

async function validInvite(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT i.token, i.household_id, h.name AS household_name FROM invites i
     JOIN households h ON h.id = i.household_id
     WHERE i.token = ? AND i.expires_at > ? AND i.uses_left > 0`
  ).bind(token, now()).first();
  return row || null;
}

async function joinHousehold(env, invite, userId) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO members (household_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`
    ).bind(invite.household_id, userId, now()),
    env.DB.prepare('UPDATE invites SET uses_left = uses_left - 1 WHERE token = ?').bind(invite.token),
  ]);
}

// ---------- rutter ----------
async function route(request, env, url) {
  const { pathname } = url;
  const method = request.method;
  const { rpId, origin } = rpInfo(url);

  // Registrera ny användare, eller ny passkey för inloggad användare
  if (pathname === '/api/auth/register/start' && method === 'POST') {
    const { name, invite } = await body(request);
    const existing = await currentUser(request, env);
    let userId, userName;

    if (existing) {
      userId = existing.id;
      userName = existing.name;
    } else {
      userName = String(name || '').trim().slice(0, 40);
      if (!userName) throw new HttpError(400, 'Skriv ditt namn');
      const anyUser = await env.DB.prepare('SELECT 1 AS x FROM users LIMIT 1').first();
      if (anyUser && !(await validInvite(env, invite))) {
        throw new HttpError(403, 'Du behöver en inbjudningslänk från någon i familjen');
      }
      userId = newId();
    }

    const c = await saveChallenge(env, { userId, userName, invite: invite || null, existing: !!existing });
    return json({
      challengeId: c.id,
      publicKey: {
        challenge: c.challenge,
        rp: { name: env.APP_NAME || 'Backryds Lista', id: rpId },
        user: { id: b64urlEncode(new TextEncoder().encode(userId)), name: userName, displayName: userName },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
        attestation: 'none',
        timeout: 120000,
      },
    });
  }

  if (pathname === '/api/auth/register/finish' && method === 'POST') {
    const { challengeId, credential } = await body(request);
    const { challenge, data } = await takeChallenge(env, challengeId);
    let result;
    try {
      result = await verifyRegistration({ response: credential.response, expectedChallenge: challenge, expectedOrigin: origin, rpId });
    } catch (e) {
      throw new HttpError(400, e.message);
    }

    const stmts = [];
    if (!data.existing) {
      stmts.push(env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(data.userId, data.userName, now()));
    }
    stmts.push(
      env.DB.prepare('INSERT INTO credentials (id, user_id, public_key, alg, counter, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(result.credentialId, data.userId, result.publicKey, result.alg, result.counter, now())
    );
    await env.DB.batch(stmts);

    if (data.invite) {
      const inv = await validInvite(env, data.invite);
      if (inv) await joinHousehold(env, inv, data.userId);
    }

    const headers = data.existing ? {} : { 'set-cookie': await createSession(env, data.userId, url) };
    return json({ ok: true }, 200, headers);
  }

  if (pathname === '/api/auth/login/start' && method === 'POST') {
    const c = await saveChallenge(env, {});
    return json({
      challengeId: c.id,
      publicKey: { challenge: c.challenge, rpId, userVerification: 'preferred', timeout: 120000 },
    });
  }

  if (pathname === '/api/auth/login/finish' && method === 'POST') {
    const { challengeId, credential, invite } = await body(request);
    const { challenge } = await takeChallenge(env, challengeId);
    const cred = await env.DB.prepare('SELECT * FROM credentials WHERE id = ?').bind(credential?.id || '').first();
    if (!cred) throw new HttpError(400, 'Okänd nyckel – registrera dig först');
    let result;
    try {
      result = await verifyAuthentication({ response: credential.response, expectedChallenge: challenge, expectedOrigin: origin, rpId, credential: cred });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    await env.DB.prepare('UPDATE credentials SET counter = ? WHERE id = ?').bind(result.newCounter, cred.id).run();
    if (invite) {
      const inv = await validInvite(env, invite);
      if (inv) await joinHousehold(env, inv, cred.user_id);
    }
    return json({ ok: true }, 200, { 'set-cookie': await createSession(env, cred.user_id, url) });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const token = readCookie(request, SESSION_COOKIE);
    if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
    return json({ ok: true }, 200, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0` });
  }

  if (pathname === '/api/me' && method === 'GET') {
    const user = await currentUser(request, env);
    if (!user) return json({ user: null });
    const { results } = await env.DB.prepare(
      `SELECT h.id, h.name, m.role FROM members m JOIN households h ON h.id = m.household_id
       WHERE m.user_id = ? ORDER BY m.joined_at`
    ).bind(user.id).all();
    return json({ user, households: results, defaultStore: env.DEFAULT_STORE || null });
  }

  if (pathname === '/api/households' && method === 'POST') {
    const user = await requireUser(request, env);
    const name = String((await body(request)).name || '').trim().slice(0, 60) || 'Hemma';
    const id = newId();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO households (id, name, created_by, created_at) VALUES (?, ?, ?, ?)').bind(id, name, user.id, now()),
      env.DB.prepare(`INSERT INTO members (household_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`).bind(id, user.id, now()),
    ]);
    return json({ id, name });
  }

  let m = pathname.match(/^\/api\/households\/([\w-]+)\/invite$/);
  if (m && method === 'POST') {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const token = randomB64url(18);
    await env.DB.prepare('INSERT INTO invites (token, household_id, created_by, expires_at, uses_left) VALUES (?, ?, ?, ?, 10)')
      .bind(token, m[1], user.id, now() + INVITE_DAYS * 86400_000).run();
    return json({ token, url: `${origin}/#join=${token}`, days: INVITE_DAYS });
  }

  m = pathname.match(/^\/api\/households\/([\w-]+)\/members$/);
  if (m && method === 'GET') {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const { results } = await env.DB.prepare(
      `SELECT u.id, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.household_id = ? ORDER BY m.joined_at`
    ).bind(m[1]).all();
    return json({ members: results });
  }

  m = pathname.match(/^\/api\/invite\/([\w-]+)$/);
  if (m && method === 'GET') {
    const inv = await validInvite(env, m[1]);
    if (!inv) throw new HttpError(404, 'Inbjudan har gått ut eller använts');
    return json({ household: inv.household_name });
  }

  if (pathname === '/api/join' && method === 'POST') {
    const user = await requireUser(request, env);
    const inv = await validInvite(env, (await body(request)).token);
    if (!inv) throw new HttpError(404, 'Inbjudan har gått ut eller använts');
    await joinHousehold(env, inv, user.id);
    return json({ ok: true, householdId: inv.household_id });
  }

  // ---------- AI: föreslå avdelning ----------
  m = pathname.match(/^\/api\/households\/([\w-]+)\/categorize$/);
  if (m && method === 'POST') {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const { names } = await body(request);
    try {
      return json({ suggestions: await suggestCategories(env, Array.isArray(names) ? names : []) });
    } catch (e) {
      return json({ suggestions: {}, error: 'AI-förslag gick inte att hämta just nu' });
    }
  }

  // ---------- AI: tolka foto av kyl/skafferi/vara ----------
  m = pathname.match(/^\/api\/households\/([\w-]+)\/photo$/);
  if (m && method === 'POST') {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const b = await body(request);
    try {
      return json(await analyzePhoto(env, { image: b.image, mode: b.mode, usual: b.usual }));
    } catch (e) {
      throw new HttpError(502, e.message || 'Bilden kunde inte tolkas');
    }
  }

  // ---------- prisjämförelse ----------
  m = pathname.match(/^\/api\/households\/([\w-]+)\/prices$/);
  if (m && method === 'POST') {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const { queries } = await body(request);
    return json(await comparePrices(Array.isArray(queries) ? queries : []));
  }

  // ---------- agentnyckel (för Claude / MCP) ----------
  m = pathname.match(/^\/api\/households\/([\w-]+)\/agent$/);
  if (m) {
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    if (method === 'POST') {
      const token = randomB64url(24);
      await env.DB.prepare('INSERT INTO agent_tokens (token_hash, household_id, created_by, created_at) VALUES (?, ?, ?, ?)')
        .bind(await hashToken(token), m[1], user.id, now()).run();
      return json({ mcpUrl: `${origin}/mcp/${token}`, restUrl: `${origin}/api/agent/${token}/list` });
    }
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM agent_tokens WHERE household_id = ?').bind(m[1]).run();
      return json({ ok: true });
    }
    if (method === 'GET') {
      const r = await env.DB.prepare('SELECT count(*) AS n FROM agent_tokens WHERE household_id = ?').bind(m[1]).first();
      return json({ active: r.n });
    }
  }

  m = pathname.match(/^\/api\/agent\/([\w-]+)\/(list|usual|prices|add|check)$/);
  if (m) {
    const householdId = await householdForToken(env, m[1]);
    const action = m[2];
    if (action === 'list') return json(await runTool(env, householdId, 'get_shopping_list'));
    if (action === 'usual') return json(await runTool(env, householdId, 'get_usual_items'));
    if (action === 'prices') return json(await runTool(env, householdId, 'compare_prices', { queries: url.searchParams.getAll('q') }));
    if (action === 'add' && method === 'POST') return json(await runTool(env, householdId, 'add_items', await body(request)));
    if (action === 'check' && method === 'POST') return json(await runTool(env, householdId, 'check_off_items', await body(request)));
  }

  m = pathname.match(/^\/mcp\/([\w-]+)\/?$/);
  if (m) {
    const householdId = await householdForToken(env, m[1]);
    return handleMcp(request, env, householdId);
  }

  m = pathname.match(/^\/api\/households\/([\w-]+)\/ws$/);
  if (m) {
    if (request.headers.get('Upgrade') !== 'websocket') throw new HttpError(426, 'WebSocket krävs');
    const user = await requireUser(request, env);
    await requireMember(env, m[1], user.id);
    const stub = env.ROOM.get(env.ROOM.idFromName(m[1]));
    const headers = new Headers(request.headers);
    headers.set('X-User-Id', user.id);
    headers.set('X-User-Name', encodeURIComponent(user.name));
    headers.set('X-Default-Store', encodeURIComponent(env.DEFAULT_STORE || ''));
    return stub.fetch(new Request('https://room/ws', { headers }));
  }

  throw new HttpError(404, 'Finns inte');
}
