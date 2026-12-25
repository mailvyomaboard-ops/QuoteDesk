-- QuoteDesk v3.0 — Supabase PostgreSQL Schema & Row-Level Security
-- Safe to run multiple times (idempotent).

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  company TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  updated_by TEXT
);
CREATE INDEX IF NOT EXISTS records_company_kind ON records(company, kind);
CREATE INDEX IF NOT EXISTS records_company_kind_updated ON records(company, kind, updated_at);
CREATE INDEX IF NOT EXISTS records_company_kind_active ON records(company, kind, deleted_at);

CREATE TABLE IF NOT EXISTS counters (
  company TEXT NOT NULL,
  day TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY (company, day)
);

CREATE TABLE IF NOT EXISTS audit (
  id BIGSERIAL PRIMARY KEY,
  company TEXT NOT NULL,
  action TEXT NOT NULL,
  record_id TEXT,
  at TEXT NOT NULL,
  actor_id TEXT,
  actor_email TEXT,
  ip TEXT,
  request_id TEXT
);
CREATE INDEX IF NOT EXISTS audit_company_id ON audit(company, id DESC);
CREATE INDEX IF NOT EXISTS audit_action_id ON audit(action, id DESC);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  companies TEXT NOT NULL DEFAULT '["alliance","green-gallery"]',
  active INTEGER NOT NULL DEFAULT 1,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX IF NOT EXISTS users_email ON users(email);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL,
  replaced_by TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_family_id ON sessions(family_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS revoked_jtis (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revoked_jtis_expires_at ON revoked_jtis(expires_at);

-- Lock down Supabase PostgREST / anon API access completely (Zero-Trust: backend connects via Postgres pool).
ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE records ENABLE ROW LEVEL SECURITY;
ALTER TABLE counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE revoked_jtis ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES (300) ON CONFLICT (version) DO NOTHING;
