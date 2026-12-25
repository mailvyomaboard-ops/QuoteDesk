'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const SCHEMA_SQL_PATH = path.join(__dirname, '..', 'supabase', 'migrations', '001_init.sql');

/**
 * Wraps a parameterized Postgres query onto a familiar { get, all, run } interface.
 * Time Complexity: O(1) wrapper overhead; query cost depends on indexed Postgres plan.
 * Space Complexity: O(M) rows returned.
 */
function makePgStmt(queryable, sql) {
  return {
    async get(...params) {
      const res = await queryable.query(sql, params);
      return res.rows[0] || undefined;
    },
    async all(...params) {
      const res = await queryable.query(sql, params);
      return res.rows;
    },
    async run(...params) {
      const res = await queryable.query(sql, params);
      return { changes: res.rowCount || 0 };
    }
  };
}

function buildPgStmts(queryable) {
  return {
    // Secrets
    getSecret: makePgStmt(queryable, 'SELECT value FROM app_secrets WHERE name = $1'),
    setSecret: makePgStmt(
      queryable,
      'INSERT INTO app_secrets (name, value, created_at) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING'
    ),

    // Records
    getRecordById: makePgStmt(
      queryable,
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = $1 AND kind = $2 AND id = $3'
    ),
    listActiveRecords: makePgStmt(
      queryable,
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = $1 AND kind = $2 AND deleted_at IS NULL ORDER BY updated_at DESC'
    ),
    listAllRecords: makePgStmt(
      queryable,
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = $1 AND kind = $2 ORDER BY updated_at DESC'
    ),
    listRecordsSince: makePgStmt(
      queryable,
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = $1 AND kind = $2 AND updated_at > $3 ORDER BY updated_at ASC'
    ),
    listActiveByCompany: makePgStmt(
      queryable,
      'SELECT id, company, kind, data, updated_at, version, deleted_at, updated_by FROM records WHERE company = $1 AND deleted_at IS NULL ORDER BY kind ASC, updated_at DESC'
    ),
    insertRecord: makePgStmt(
      queryable,
      `INSERT INTO records (id, company, kind, data, updated_at, version, deleted_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`
    ),
    updateRecord: makePgStmt(
      queryable,
      `UPDATE records
       SET data = $1, updated_at = $2, version = $3, deleted_at = NULL, updated_by = $4
       WHERE id = $5 AND company = $6 AND kind = $7`
    ),
    softDeleteRecord: makePgStmt(
      queryable,
      `UPDATE records
       SET deleted_at = $1, updated_at = $2, version = $3, updated_by = $4
       WHERE company = $5 AND kind = $6 AND (id = $7 OR id = $8) AND deleted_at IS NULL`
    ),
    deleteAllCompanyRecords: makePgStmt(queryable, 'DELETE FROM records WHERE company = $1'),

    // Counters (atomic UPSERT)
    nextCounter: makePgStmt(
      queryable,
      `INSERT INTO counters (company, day, value) VALUES ($1, $2, 1)
       ON CONFLICT (company, day) DO UPDATE SET value = counters.value + 1
       RETURNING value`
    ),

    // Audit
    insertAudit: makePgStmt(
      queryable,
      `INSERT INTO audit (company, action, record_id, at, actor_id, actor_email, ip, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`
    ),
    listAudit: makePgStmt(
      queryable,
      `SELECT id, action, record_id AS "recordId", at, actor_id AS "actorId", actor_email AS "actorEmail", ip, request_id AS "requestId"
       FROM audit WHERE company = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`
    ),
    listAuditByAction: makePgStmt(
      queryable,
      `SELECT id, action, record_id AS "recordId", at, actor_id AS "actorId", actor_email AS "actorEmail", ip, request_id AS "requestId"
       FROM audit WHERE company = $1 AND action = $2 ORDER BY id DESC LIMIT $3 OFFSET $4`
    ),
    pruneAudit: makePgStmt(
      queryable,
      `DELETE FROM audit WHERE company = $1 AND id NOT IN (
         SELECT id FROM audit WHERE company = $2 ORDER BY id DESC LIMIT $3
       )`
    ),

    // Users
    countUsers: makePgStmt(queryable, 'SELECT COUNT(*)::int AS count FROM users'),
    countActiveOwners: makePgStmt(
      queryable,
      "SELECT COUNT(*)::int AS count FROM users WHERE role = 'owner' AND active = 1"
    ),
    getUserByEmail: makePgStmt(queryable, 'SELECT * FROM users WHERE email = $1'),
    getUserById: makePgStmt(queryable, 'SELECT * FROM users WHERE id = $1'),
    listUsers: makePgStmt(
      queryable,
      'SELECT id, email, name, role, companies, active, token_version AS "tokenVersion", created_at AS "createdAt", updated_at AS "updatedAt", last_login_at AS "lastLoginAt" FROM users ORDER BY created_at ASC'
    ),
    insertUser: makePgStmt(
      queryable,
      `INSERT INTO users (id, email, name, password_hash, role, companies, active, token_version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 1, $7, $8)`
    ),
    updateUserLogin: makePgStmt(
      queryable,
      'UPDATE users SET last_login_at = $1, updated_at = $2 WHERE id = $3'
    ),
    updateUserPassword: makePgStmt(
      queryable,
      'UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = $2 WHERE id = $3'
    ),
    updateUserAccess: makePgStmt(
      queryable,
      'UPDATE users SET name = $1, role = $2, companies = $3, active = $4, token_version = token_version + 1, updated_at = $5 WHERE id = $6'
    ),
    bumpTokenVersion: makePgStmt(
      queryable,
      'UPDATE users SET token_version = token_version + 1, updated_at = $1 WHERE id = $2'
    ),

    // Sessions
    insertSession: makePgStmt(
      queryable,
      `INSERT INTO sessions (token_hash, user_id, family_id, replaced_by, revoked_at, created_at, expires_at, user_agent, ip)
       VALUES ($1, $2, $3, NULL, NULL, $4, $5, $6, $7)`
    ),
    getSession: makePgStmt(queryable, 'SELECT * FROM sessions WHERE token_hash = $1'),
    markSessionRotated: makePgStmt(
      queryable,
      'UPDATE sessions SET replaced_by = $1, revoked_at = $2 WHERE token_hash = $3 AND revoked_at IS NULL'
    ),
    revokeSession: makePgStmt(
      queryable,
      'UPDATE sessions SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL'
    ),
    revokeSessionFamily: makePgStmt(
      queryable,
      'UPDATE sessions SET revoked_at = $1 WHERE family_id = $2 AND revoked_at IS NULL'
    ),
    revokeAllUserSessions: makePgStmt(
      queryable,
      'UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL'
    ),
    pruneExpiredSessions: makePgStmt(queryable, 'DELETE FROM sessions WHERE expires_at <= $1'),

    // Revoked JWT IDs
    revokeJti: makePgStmt(
      queryable,
      'INSERT INTO revoked_jtis (jti, expires_at) VALUES ($1, $2) ON CONFLICT (jti) DO NOTHING'
    ),
    isJtiRevoked: makePgStmt(
      queryable,
      'SELECT 1 FROM revoked_jtis WHERE jti = $1 AND expires_at > $2'
    ),
    pruneExpiredJtis: makePgStmt(queryable, 'DELETE FROM revoked_jtis WHERE expires_at <= $1'),

    // Health check
    ping: makePgStmt(queryable, 'SELECT 1 AS ok')
  };
}

/**
 * Initializes the Supabase / PostgreSQL connection pool and ensures schema + RLS exist.
 * Time Complexity: O(1) steady-state per query. Space Complexity: O(P) pooled connections.
 */
async function initPostgresDatabase(config) {
  const isLocalHost = /^postgres(?:ql)?:\/\/[^@]*@(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(
    config.databaseUrl
  );
  const useSsl = !isLocalHost || config.dbSslForce;
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: useSsl ? { rejectUnauthorized: config.dbSslRejectUnauthorized } : false
  });

  pool.on('error', (err) => {
    console.error('[QuoteDesk] Postgres pool error:', err?.message || err);
  });

  // Apply idempotent schema & RLS policies on startup.
  const schemaSql = fs.readFileSync(SCHEMA_SQL_PATH, 'utf8');
  await pool.query(schemaSql);

  const stmts = buildPgStmts(pool);

  let jwtSecret = config.jwtSecret;
  if (!jwtSecret) {
    const existing = await stmts.getSecret.get('jwt_secret');
    if (existing && existing.value && existing.value.length >= 32) {
      jwtSecret = existing.value;
    } else {
      const generated = crypto.randomBytes(48).toString('base64url');
      await stmts.setSecret.run('jwt_secret', generated, new Date().toISOString());
      jwtSecret = (await stmts.getSecret.get('jwt_secret')).value;
    }
  }

  /**
   * Executes an ACID transaction on a dedicated pooled client.
   * Time Complexity: O(Q) queries inside transaction. Space Complexity: O(1).
   */
  async function runTx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const txStmts = buildPgStmts(client);
      const result = await fn(txStmts);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function allocateNext(company, day) {
    const row = await stmts.nextCounter.get(company, day);
    return Number(row.value);
  }

  function logAudit({ company = 'alliance', action, recordId = null, actor = null, ip = null, requestId = null }) {
    stmts.insertAudit
      .run(
        String(company),
        String(action).slice(0, 64),
        recordId ? String(recordId).slice(0, 128) : null,
        new Date().toISOString(),
        actor?.id ? String(actor.id).slice(0, 128) : null,
        actor?.email ? String(actor.email).slice(0, 254) : null,
        ip ? String(ip).slice(0, 64) : null,
        requestId ? String(requestId).slice(0, 64) : null
      )
      .catch((err) => {
        console.error('[QuoteDesk] Audit insert failed:', err?.message || err);
      });
  }

  async function pruneMaintenance() {
    const now = new Date().toISOString();
    try {
      await stmts.pruneExpiredSessions.run(now);
      await stmts.pruneExpiredJtis.run(now);
      await stmts.pruneAudit.run('alliance', 'alliance', config.auditRetentionRows);
      await stmts.pruneAudit.run('green-gallery', 'green-gallery', config.auditRetentionRows);
      await stmts.pruneAudit.run('system', 'system', config.auditRetentionRows);
    } catch (err) {
      console.warn('[QuoteDesk] Maintenance prune warning:', err?.message || err);
    }
  }

  async function close() {
    try {
      await pool.end();
    } catch {
      // Ignore close error on exit
    }
  }

  return {
    engine: 'postgres',
    pool,
    stmts,
    jwtSecret,
    runTx,
    logAudit,
    allocateNext,
    pruneMaintenance,
    close
  };
}

module.exports = { initPostgresDatabase };
