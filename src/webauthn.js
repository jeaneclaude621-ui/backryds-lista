// Minimal WebAuthn (passkeys) utan externa bibliotek.
// Stödjer ES256 (iPhone/iCloud-nyckelring, Android) och RS256 (Windows Hello).
// Attestering begärs som "none", så vi litar på nyckeln som registreras.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomB64url(n = 32) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(n)));
}

export async function sha256(data) {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------- CBOR (räcker för attestationObject och COSE-nycklar) ----------
export function cborDecode(bytes, start = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;

  function readLength(info) {
    if (info < 24) return info;
    if (info === 24) return view.getUint8(pos++);
    if (info === 25) { const v = view.getUint16(pos); pos += 2; return v; }
    if (info === 26) { const v = view.getUint32(pos); pos += 4; return v; }
    if (info === 27) {
      const hi = view.getUint32(pos), lo = view.getUint32(pos + 4); pos += 8;
      return hi * 2 ** 32 + lo;
    }
    throw new Error('CBOR: obestämd längd stöds inte');
  }

  function item() {
    const initial = view.getUint8(pos++);
    const major = initial >> 5;
    const info = initial & 0x1f;
    switch (major) {
      case 0: return readLength(info);
      case 1: return -1 - readLength(info);
      case 2: { const len = readLength(info); const v = bytes.slice(pos, pos + len); pos += len; return v; }
      case 3: { const len = readLength(info); const v = dec.decode(bytes.subarray(pos, pos + len)); pos += len; return v; }
      case 4: { const len = readLength(info); const arr = []; for (let i = 0; i < len; i++) arr.push(item()); return arr; }
      case 5: { const len = readLength(info); const map = new Map(); for (let i = 0; i < len; i++) { const k = item(); map.set(k, item()); } return map; }
      case 6: readLength(info); return item(); // tagg: ignorera
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22 || info === 23) return null;
        throw new Error('CBOR: flyttal stöds inte');
      default: throw new Error('CBOR: okänd typ');
    }
  }

  const value = item();
  return { value, end: pos };
}

// ---------- authenticatorData ----------
export function parseAuthData(authData) {
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const rpIdHash = authData.slice(0, 32);
  const flags = authData[32];
  const signCount = view.getUint32(33);
  const result = {
    rpIdHash,
    flags,
    userPresent: !!(flags & 0x01),
    userVerified: !!(flags & 0x04),
    signCount,
  };
  if (flags & 0x40) {
    let p = 37 + 16; // hoppa över AAGUID
    const idLen = view.getUint16(p); p += 2;
    result.credentialId = authData.slice(p, p + idLen); p += idLen;
    const { value } = cborDecode(authData, p);
    result.cosePublicKey = value;
  }
  return result;
}

export function coseToJwk(cose) {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    return {
      alg,
      jwk: { kty: 'EC', crv: 'P-256', x: b64urlEncode(cose.get(-2)), y: b64urlEncode(cose.get(-3)), ext: true },
    };
  }
  if (kty === 3 && alg === -257) {
    return {
      alg,
      jwk: { kty: 'RSA', n: b64urlEncode(cose.get(-1)), e: b64urlEncode(cose.get(-2)), alg: 'RS256', ext: true },
    };
  }
  throw new Error('Nyckeltypen stöds inte (alg ' + alg + ')');
}

// ECDSA-signaturer kommer DER-kodade; WebCrypto vill ha r||s (64 byte).
export function derToRaw(der) {
  if (der[0] !== 0x30) throw new Error('Ogiltig signatur');
  let p = 2;
  if (der[1] & 0x80) p = 2 + (der[1] & 0x7f);
  function readInt() {
    if (der[p++] !== 0x02) throw new Error('Ogiltig signatur');
    let len = der[p++];
    let v = der.slice(p, p + len); p += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  }
  const r = readInt();
  const s = readInt();
  const raw = new Uint8Array(64);
  raw.set(r, 0); raw.set(s, 32);
  return raw;
}

function checkClientData(clientDataJSON, expectedType, expectedChallenge, expectedOrigin) {
  const cd = JSON.parse(dec.decode(clientDataJSON));
  if (cd.type !== expectedType) throw new Error('Fel typ av begäran');
  if (cd.challenge !== expectedChallenge) throw new Error('Utmaningen stämmer inte');
  if (cd.origin !== expectedOrigin) throw new Error('Fel ursprung: ' + cd.origin);
  return cd;
}

export async function verifyRegistration({ response, expectedChallenge, expectedOrigin, rpId }) {
  const clientDataJSON = b64urlDecode(response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.create', expectedChallenge, expectedOrigin);

  const { value: att } = cborDecode(b64urlDecode(response.attestationObject));
  const authData = att.get('authData');
  const parsed = parseAuthData(authData);

  if (!equalBytes(parsed.rpIdHash, await sha256(rpId))) throw new Error('Fel domän (rpId)');
  if (!parsed.userPresent) throw new Error('Användaren bekräftade inte');
  if (!parsed.credentialId || !parsed.cosePublicKey) throw new Error('Ingen nyckel i svaret');

  const { alg, jwk } = coseToJwk(parsed.cosePublicKey);
  return {
    credentialId: b64urlEncode(parsed.credentialId),
    publicKey: JSON.stringify(jwk),
    alg,
    counter: parsed.signCount,
  };
}

export async function verifyAuthentication({ response, expectedChallenge, expectedOrigin, rpId, credential }) {
  const clientDataJSON = b64urlDecode(response.clientDataJSON);
  checkClientData(clientDataJSON, 'webauthn.get', expectedChallenge, expectedOrigin);

  const authData = b64urlDecode(response.authenticatorData);
  const parsed = parseAuthData(authData);
  if (!equalBytes(parsed.rpIdHash, await sha256(rpId))) throw new Error('Fel domän (rpId)');
  if (!parsed.userPresent) throw new Error('Användaren bekräftade inte');

  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData, 0);
  signed.set(await sha256(clientDataJSON), authData.length);

  const jwk = JSON.parse(credential.public_key);
  const sig = b64urlDecode(response.signature);
  let ok;
  if (credential.alg === -7) {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), signed);
  } else if (credential.alg === -257) {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed);
  } else {
    throw new Error('Okänd algoritm');
  }
  if (!ok) throw new Error('Signaturen stämmer inte');

  // iCloud-passkeys har alltid räknare 0; kontrollera bara när båda är > 0.
  if (parsed.signCount > 0 && credential.counter > 0 && parsed.signCount <= credential.counter) {
    throw new Error('Misstänkt kopierad nyckel (räknaren gick bakåt)');
  }
  return { newCounter: parsed.signCount };
}
