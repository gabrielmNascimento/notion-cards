-- Multi-user schema (Cloudflare D1 / SQLite).
-- Every user-owned row carries owner_id; the Worker always filters by the
-- authenticated user_id taken from the session — never from client input.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,               -- stored lower-cased
  password_hash TEXT NOT NULL,              -- pbkdf2-sha256$<iter>$<salt_b64>$<hash_b64>
  plan TEXT NOT NULL DEFAULT 'free',        -- free | pro (Stripe syncs this later)
  plan_status TEXT NOT NULL DEFAULT 'none', -- none | trialing | active | past_due | canceled
  stripe_customer_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Server-side sessions: only the SHA-256 hash of the cookie token is stored,
-- so a database leak does not leak usable sessions and logout revokes instantly.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,                      -- random session id (= cookie value)
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,          -- sha256 hex of the bearer secret
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,                 -- ISO-8601 UTC
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);

CREATE TABLE records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT '',
  profile TEXT NOT NULL DEFAULT '',
  app TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  daily_talk_plan TEXT NOT NULL DEFAULT '',
  rating1 REAL NOT NULL DEFAULT 0,
  rating2 REAL NOT NULL DEFAULT 0,
  rating3 REAL NOT NULL DEFAULT 0,
  rating4 REAL NOT NULL DEFAULT 0,
  rating5 REAL NOT NULL DEFAULT 0,
  inactive INTEGER NOT NULL DEFAULT 0,      -- 0/1
  flagged INTEGER NOT NULL DEFAULT 0,       -- 0/1
  notification INTEGER NOT NULL DEFAULT 0,  -- 0/1
  status TEXT NOT NULL DEFAULT '',
  present INTEGER NOT NULL DEFAULT 0,       -- 0/1
  extra_properties TEXT NOT NULL DEFAULT '{}', -- JSON object, replaces notion_properties
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_records_owner ON records(owner_id);
CREATE INDEX idx_records_owner_updated ON records(owner_id, updated_at DESC);

-- Ambiguous webhook matches awaiting review (replaces the old global
-- Durable Object queue). Scoped per user; pruned opportunistically.
CREATE TABLE pending_notifications (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  app TEXT NOT NULL,
  title TEXT NOT NULL,
  candidate_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of record ids
  received_at TEXT NOT NULL
);
CREATE INDEX idx_pending_owner ON pending_notifications(owner_id, received_at DESC);

-- Per-user webhook credentials: only SHA-256 hashes are stored; the raw
-- token is shown once at creation and is revocable per device.
CREATE TABLE webhook_tokens (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_webhook_owner ON webhook_tokens(owner_id);

-- Reserved for the future public API: per-user keys, same hashing model.
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_apikey_owner ON api_keys(owner_id);
