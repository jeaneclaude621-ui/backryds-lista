-- Backryds Lista – D1-schema (konton, inloggning, hushåll).
-- Själva listan, historiken och butiksordningen ligger i varje hushålls Durable Object.

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  id          TEXT PRIMARY KEY,          -- base64url credential id
  user_id     TEXT NOT NULL REFERENCES users(id),
  public_key  TEXT NOT NULL,             -- JWK (JSON)
  alg         INTEGER NOT NULL,          -- COSE-algoritm (-7 = ES256, -257 = RS256)
  counter     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id);

CREATE TABLE IF NOT EXISTS challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  data        TEXT,                      -- JSON med t.ex. namn och inbjudan
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS households (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  household_id TEXT NOT NULL REFERENCES households(id),
  user_id      TEXT NOT NULL REFERENCES users(id),
  role         TEXT NOT NULL DEFAULT 'member',   -- 'owner' | 'member'
  joined_at    INTEGER NOT NULL,
  PRIMARY KEY (household_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);

CREATE TABLE IF NOT EXISTS invites (
  token       TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id),
  created_by  TEXT NOT NULL REFERENCES users(id),
  expires_at  INTEGER NOT NULL,
  uses_left   INTEGER NOT NULL DEFAULT 10
);

-- Nycklar för AI-agenten (MCP/REST). Bara hashen sparas.
CREATE TABLE IF NOT EXISTS agent_tokens (
  token_hash   TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id),
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   INTEGER NOT NULL
);
