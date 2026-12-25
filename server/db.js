'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { initPostgresDatabase } = require('./db-postgres');

/**
 * Checks whether a table contains a given column (used for safe additive migrations).
 * Time Complexity: O(C) where C is column count on the table.
 * Space Complexity: O(C).
 * @param {import('better-sqlite3').Database} db
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
const ALLOWED_PRAGMA_TABLES = new Set(['records', 'audit']);

function hasColumn(db, table, column) {
  if (!ALLOWED_PRAGMA_TABLES.has(table)) {
    throw new Error(`Disallowed table in schema inspection: ${table}`);
  }
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

/**
 * Opens and migrates the SQLite database with WAL durability and prepared statements.
 * Auto-creates parent directory if missing.
 * Time Complexity: O(1) steady-state per query using prepared statements and composite indexes.
 * Space Complexity: O(1) connection overhead.
 * @param {object} config
 */
async function initDatabase(config) {
  if (config.databaseUrl) {
    return initPostgresDatabase(config);
  }
  const dbDir = path.dirname(config.dbFile);
  if (config.dbFile !== ':memory:') {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const db = new Database(config.dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  db.pragma('temp_store = MEMORY');

  // Base schema (v1 -> v3 compatible).
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_secrets (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      created_at TEXT NOT NULL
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
      id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      user_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      replaced_by TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      user_agent TEXT,
      ip TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_family_id ON sessions(family_id);
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS revoked_jtis (
      jti TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS revoked_jtis_expires_at ON revoked_jtis(expires_at);
  `);

  // Safe additive migrations for pre-existing v2.x SQLite files.
  const applyMigrations = db.transaction(() => {
    if (!hasColumn(db, 'records', 'version')) {
      db.exec('ALTER TABLE records ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
    }
    if (!hasColumn(db, 'records', 'deleted_at')) {
      db.exec('ALTER TABLE records ADD COLUMN deleted_at TEXT');
    }
    if (!hasColumn(db, 'records', 'updated_by')) {
      db.exec('ALTER TABLE records ADD COLUMN updated_by TEXT');
    }
    if (!hasColumn(db, 'audit', 'actor_id')) {
      db.exec('ALTER TABLE audit ADD COLUMN actor_id TEXT');
    }
    if (!hasColumn(db, 'audit', 'actor_email')) {
      db.exec('ALTER TABLE audit ADD COLUMN actor_email TEXT');
    }
    if (!hasColumn(db, 'audit', 'ip')) {
      db.exec('ALTER TABLE audit ADD COLUMN ip TEXT');
    }
    if (!hasColumn(db, 'audit', 'request_id')) {
      db.exec('ALTER TABLE audit ADD COLUMN request_id TEXT');
    }
    db.prepare(
      'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)'
    ).run(300, new Date().toISOString());
  });
  applyMigrations();

  // Prepared statements (compiled once for O(1) execution overhead).
  const stmts = {
    // Secrets
    getSecret: db.prepare('SELECT value FROM app_secrets WHERE name = ?'),
    setSecret: db.prepare(
      'INSERT OR IGNORE INTO app_secrets (name, value, created_at) VALUES (?, ?, ?)'
    ),

    // Records
    getRecordById: db.prepare(
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = ? AND kind = ? AND id = ?'
    ),
    listActiveRecords: db.prepare(
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = ? AND kind = ? AND deleted_at IS NULL ORDER BY updated_at DESC'
    ),
    listAllRecords: db.prepare(
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = ? AND kind = ? ORDER BY updated_at DESC'
    ),
    listRecordsSince: db.prepare(
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = ? AND kind = ? AND updated_at > ? ORDER BY updated_at ASC'
    ),
    listActiveByCompany: db.prepare(
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = ? AND deleted_at IS NULL ORDER BY kind ASC, updated_at DESC'
    ),
    insertRecord: db.prepare(
      `INSERT INTO records (id, company, kind, data, updated_at, version, deleted_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
    ),
    updateRecord: db.prepare(
      `UPDATE records
       SET data = ?, updated_at = ?, version = ?, deleted_at = NULL, updated_by = ?
       WHERE id = ? AND company = ? AND kind = ?`
    ),
    softDeleteRecord: db.prepare(
      `UPDATE records
       SET deleted_at = ?, updated_at = ?, version = ?, updated_by = ?
       WHERE company = ? AND kind = ? AND (id = ? OR id = ?) AND deleted_at IS NULL`
    ),
    deleteAllCompanyRecords: db.prepare(
      'DELETE FROM records WHERE company = ?'
    ),

    // Counters
    ensureCounter: db.prepare(
      'INSERT INTO counters (company, day, value) VALUES (?, ?, 0) ON CONFLICT(company, day) DO NOTHING'
    ),
    incCounter: db.prepare(
      'UPDATE counters SET value = value + 1 WHERE company = ? AND day = ?'
    ),
    getCounter: db.prepare(
      'SELECT value FROM counters WHERE company = ? AND day = ?'
    ),

    // Audit
    insertAudit: db.prepare(
      `INSERT INTO audit (company, action, record_id, at, actor_id, actor_email, ip, request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    listAudit: db.prepare(
      `SELECT id, action, record_id AS recordId, at, actor_id AS actorId, actor_email AS actorEmail, ip, request_id AS requestId
       FROM audit WHERE company = ? ORDER BY id DESC LIMIT ? OFFSET ?`
    ),
    listAuditByAction: db.prepare(
      `SELECT id, action, record_id AS recordId, at, actor_id AS actorId, actor_email AS actorEmail, ip, request_id AS requestId
       FROM audit WHERE company = ? AND action = ? ORDER BY id DESC LIMIT ? OFFSET ?`
    ),
    pruneAudit: db.prepare(
      `DELETE FROM audit WHERE company = ? AND id NOT IN (
         SELECT id FROM audit WHERE company = ? ORDER BY id DESC LIMIT ?
       )`
    ),

    // Users
    countUsers: db.prepare('SELECT COUNT(*) AS count FROM users'),
    countActiveOwners: db.prepare(
      "SELECT COUNT(*) AS count FROM users WHERE role = 'owner' AND active = 1"
    ),
    getUserByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    getUserById: db.prepare('SELECT * FROM users WHERE id = ?'),
    listUsers: db.prepare(
      'SELECT id, email, name, role, companies, active, token_version AS tokenVersion, created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt FROM users ORDER BY created_at ASC'
    ),
    insertUser: db.prepare(
      `INSERT INTO users (id, email, name, password_hash, role, companies, active, token_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
    ),
    updateUserLogin: db.prepare(
      'UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?'
    ),
    updateUserPassword: db.prepare(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?'
    ),
    updateUserAccess: db.prepare(
      'UPDATE users SET name = ?, role = ?, companies = ?, active = ?, token_version = token_version + 1, updated_at = ? WHERE id = ?'
    ),
    bumpTokenVersion: db.prepare(
      'UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?'
    ),

    // Sessions (rotating refresh tokens)
    insertSession: db.prepare(
      `INSERT INTO sessions (token_hash, user_id, family_id, replaced_by, revoked_at, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?)`
    ),
    getSession: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
    markSessionRotated: db.prepare(
      'UPDATE sessions SET replaced_by = ?, revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL'
    ),
    revokeSession: db.prepare(
      'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL'
    ),
    revokeSessionFamily: db.prepare(
      'UPDATE sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL'
    ),
    revokeAllUserSessions: db.prepare(
      'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
    ),
    pruneExpiredSessions: db.prepare(
      'DELETE FROM sessions WHERE expires_at <= ?'
    ),

    // Revoked access JWT IDs
    revokeJti: db.prepare(
      'INSERT OR IGNORE INTO revoked_jtis (jti, expires_at) VALUES (?, ?)'
    ),
    isJtiRevoked: db.prepare(
      'SELECT 1 FROM revoked_jtis WHERE jti = ? AND expires_at > ?'
    ),
    pruneExpiredJtis: db.prepare(
      'DELETE FROM revoked_jtis WHERE expires_at <= ?'
    ),

    // Health check
    ping: db.prepare('SELECT 1 AS ok')
  };

  // Resolve JWT signing secret (env wins in production; DB fallback allowed only in dev/opt-in).
  let jwtSecret = config.jwtSecret;
  if (!jwtSecret) {
    const existing = stmts.getSecret.get('jwt_secret');
    if (existing && existing.value && existing.value.length >= 32) {
      jwtSecret = existing.value;
    } else {
      const generated = crypto.randomBytes(48).toString('base64url');
      stmts.setSecret.run('jwt_secret', generated, new Date().toISOString());
      jwtSecret = stmts.getSecret.get('jwt_secret').value;
    }
    if (config.isProd) {
      console.warn(
        '[QuoteDesk] Security notice: ALLOW_DB_JWT_SECRET enabled — signing secret stored in SQLite. Prefer JWT_SECRET env var / secret manager.'
      );
    }
  }

  /**
   * Inserts an audit log entry safely (never throws to break user request).
   * Time Complexity: O(1) amortized. Space Complexity: O(1).
   */
  function logAudit({ company = 'alliance', action, recordId = null, actor = null, ip = null, requestId = null }) {
    try {
      stmts.insertAudit.run(
        String(company),
        String(action).slice(0, 64),
        recordId ? String(recordId).slice(0, 128) : null,
        new Date().toISOString(),
        actor?.id ? String(actor.id).slice(0, 128) : null,
        actor?.email ? String(actor.email).slice(0, 254) : null,
        ip ? String(ip).slice(0, 64) : null,
        requestId ? String(requestId).slice(0, 64) : null
      );
    } catch (err) {
      console.error('[QuoteDesk] Audit insert failed:', err?.message || err);
    }
  }

  /**
   * Atomically allocates the next daily quotation sequence number.
   * Time Complexity: O(log D). Space Complexity: O(1).
   */
  const allocateNext = db.transaction((company, day) => {
    stmts.ensureCounter.run(company, day);
    stmts.incCounter.run(company, day);
    return stmts.getCounter.get(company, day).value;
  });

  /**
   * Runs periodic database retention cleanup.
   * Time Complexity: O(E + A) bounded by expired rows. Space Complexity: O(1).
   */
  function pruneMaintenance() {
    const now = new Date().toISOString();
    try {
      stmts.pruneExpiredSessions.run(now);
      stmts.pruneExpiredJtis.run(now);
      stmts.pruneAudit.run('alliance', 'alliance', config.auditRetentionRows);
      stmts.pruneAudit.run('green-gallery', 'green-gallery', config.auditRetentionRows);
      stmts.pruneAudit.run('system', 'system', config.auditRetentionRows);
    } catch (err) {
      console.warn('[QuoteDesk] Maintenance prune warning:', err?.message || err);
    }
  }

  /**
   * Flushes WAL journal and closes SQLite handle cleanly.
   */
  function close() {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Ignore checkpoint error during exit.
    }
    try {
      db.close();
    } catch {
      // Ignore close error during exit.
    }
  }

  // Serialized async transaction runner matching Postgres runTx(async (txStmts) => ...).
  let txQueue = Promise.resolve();
  function runTx(fn) {
    const run = txQueue.then(async () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(stmts);
        db.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
    txQueue = run.catch(() => {});
    return run;
  }

  return {
    engine: 'sqlite',
    db,
    stmts,
    jwtSecret,
    runTx,
    logAudit,
    allocateNext,
    pruneMaintenance,
    close
  };
}

module.exports = { initDatabase };
