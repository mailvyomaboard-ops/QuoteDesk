'use strict';

const express = require('express');
const helmet = require('helmet');
const Database = require('better-sqlite3');
const path = require('path');
const crypto = require('crypto');

const app = express();
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'quotedesk.sqlite');
const PORT = Math.max(1, Math.min(65535, Number(process.env.PORT) || 3000));
const TOKEN = String(process.env.QUOTEDESK_TOKEN || '').trim();
const CORS_ORIGINS = new Set(
  String(process.env.CORS_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const VALID_COMPANIES = new Set(['alliance', 'green-gallery']);
const VALID_KINDS = new Set(['quotes', 'clients', 'products', 'settings']);
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

// Pre-hash configured bearer token once so comparisons are fixed-length O(1).
const TOKEN_HASH = TOKEN
  ? crypto.createHash('sha256').update(TOKEN, 'utf8').digest()
  : null;

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    company TEXT NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_company_kind ON records(company, kind);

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
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_company_id ON audit(company, id DESC);
`);

// Prepared statements (compiled once for O(1) reuse).
const stmts = {
  listRecords: db.prepare(
    'SELECT id, data, updated_at FROM records WHERE company = ? AND kind = ? ORDER BY updated_at DESC'
  ),
  upsertRecord: db.prepare(
    `INSERT INTO records (id, company, kind, data, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       company = excluded.company,
       kind = excluded.kind,
       data = excluded.data,
       updated_at = excluded.updated_at`
  ),
  deleteRecord: db.prepare(
    'DELETE FROM records WHERE company = ? AND kind = ? AND (id = ? OR id = ?)'
  ),
  ensureCounter: db.prepare(
    'INSERT INTO counters (company, day, value) VALUES (?, ?, 0) ON CONFLICT(company, day) DO NOTHING'
  ),
  incCounter: db.prepare(
    'UPDATE counters SET value = value + 1 WHERE company = ? AND day = ?'
  ),
  getCounter: db.prepare(
    'SELECT value FROM counters WHERE company = ? AND day = ?'
  ),
  insertAudit: db.prepare(
    'INSERT INTO audit (company, action, record_id, at) VALUES (?, ?, ?, ?)'
  ),
  listAudit: db.prepare(
    'SELECT action, record_id AS recordId, at FROM audit WHERE company = ? ORDER BY id DESC LIMIT 200'
  )
};

// Security headers with CSP compatible with offline PWA + raster data URI thumbnails.
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false
  })
);
app.use(express.json({ limit: '2mb' }));

// Optional explicit CORS allow-list (Zero-Trust: disabled unless CORS_ORIGIN is configured).
if (CORS_ORIGINS.size > 0) {
  app.use('/api', (req, res, next) => {
    const origin = String(req.headers.origin || '');
    if (origin && CORS_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });
}

/**
 * Creates a lightweight fixed-window IP rate limiter.
 * Time Complexity: O(1) average per request.
 * Space Complexity: O(K) where K is active client IPs (capped with periodic prune).
 * @param {number} maxRequests
 * @param {number} windowMs
 */
function createRateLimiter(maxRequests, windowMs) {
  const buckets = new Map();
  const MAX_BUCKETS = 5000;

  const prune = (now) => {
    for (const [ip, entry] of buckets) {
      if (now >= entry.resetAt) buckets.delete(ip);
    }
    if (buckets.size > MAX_BUCKETS) {
      const overflow = buckets.size - MAX_BUCKETS;
      let removed = 0;
      for (const ip of buckets.keys()) {
        buckets.delete(ip);
        if (++removed >= overflow) break;
      }
    }
  };

  return (ip) => {
    const now = Date.now();
    if (buckets.size > MAX_BUCKETS) prune(now);
    const key = String(ip || 'unknown');
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    return {
      allowed: entry.count <= maxRequests,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  };
}

const apiLimiter = createRateLimiter(120, 60 * 1000);
const authFailCounts = new Map();

/**
 * Checks whether an IP is currently locked out for repeated auth failures.
 * Time Complexity: O(1) average.
 * Space Complexity: O(K) active offending IPs.
 */
function isAuthBlocked(ip) {
  const now = Date.now();
  const entry = authFailCounts.get(ip);
  if (!entry) return 0;
  if (now >= entry.resetAt) {
    authFailCounts.delete(ip);
    return 0;
  }
  return entry.count >= 15 ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  if (authFailCounts.size > 5000) {
    for (const [k, v] of authFailCounts) {
      if (now >= v.resetAt) authFailCounts.delete(k);
    }
  }
  let entry = authFailCounts.get(ip);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + 60 * 1000 };
    authFailCounts.set(ip, entry);
  }
  entry.count += 1;
}

/**
 * Zero-Trust bearer token authentication middleware.
 * Uses SHA-256 + timingSafeEqual so token length is never leaked.
 * Time Complexity: O(1) (fixed 32-byte digest comparison).
 * Space Complexity: O(1).
 */
function auth(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!TOKEN_HASH) {
    return res.status(503).json({
      error: 'Cloud API is not configured. Set QUOTEDESK_TOKEN.'
    });
  }
  const retryAfter = isAuthBlocked(ip);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({
      error: 'Too many failed authentication attempts. Please retry shortly.'
    });
  }
  const rawHeader = String(req.headers.authorization || '');
  const got = rawHeader.replace(/^Bearer\s+/i, '');
  const gotHash = crypto.createHash('sha256').update(got, 'utf8').digest();
  if (!rawHeader || !crypto.timingSafeEqual(gotHash, TOKEN_HASH)) {
    recordAuthFailure(ip);
    return res.status(401).json({ error: 'Unauthorised' });
  }
  authFailCounts.delete(ip);
  return next();
}

/**
 * Rate-limit middleware applied to all /api endpoints.
 * Time Complexity: O(1). Space Complexity: O(1) per request.
 */
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const check = apiLimiter(ip);
  if (!check.allowed) {
    res.setHeader('Retry-After', String(check.retryAfterSec));
    return res.status(429).json({ error: 'Rate limit exceeded. Slow down and retry.' });
  }
  return next();
}

/**
 * Validates company and optional collection name.
 * Time Complexity: O(1) Set lookup. Space Complexity: O(1).
 */
function validateCollection(company, kind) {
  if (!VALID_COMPANIES.has(company)) return false;
  if (kind !== undefined && !VALID_KINDS.has(kind)) return false;
  return true;
}

/**
 * Health check endpoint (unauthenticated, rate-limited).
 * Time Complexity: O(1). Space Complexity: O(1).
 */
app.get('/api/health', rateLimit, (_req, res) => {
  res.json({
    ok: true,
    service: 'QuoteDesk API',
    configured: Boolean(TOKEN_HASH)
  });
});

app.use('/api', rateLimit, auth);

/**
 * Atomically allocate the next daily quotation sequence number for a company.
 * Declared BEFORE /api/:company/:kind so Express matches this specific route first.
 * Time Complexity: O(log D) where D is days tracked, inside an ACID transaction.
 * Space Complexity: O(1).
 */
const allocateNext = db.transaction((company, day) => {
  stmts.ensureCounter.run(company, day);
  stmts.incCounter.run(company, day);
  return stmts.getCounter.get(company, day).value;
});

app.post('/api/:company/next-number', (req, res) => {
  const { company } = req.params;
  if (!validateCollection(company)) {
    return res.status(400).json({ error: 'Invalid company' });
  }
  const day = new Date()
    .toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    .replaceAll('-', '');
  const next = allocateNext(company, day);
  const prefix = company === 'alliance' ? 'ALL' : 'GG';
  return res.json({
    id: `${prefix}-${day}-${String(next).padStart(3, '0')}`,
    sequence: next,
    day
  });
});

/**
 * Fetch recent 200 audit events for a company.
 * Declared BEFORE /api/:company/:kind so Express matches this specific route first.
 * Time Complexity: O(log A + 200) via audit_company_id composite index.
 * Space Complexity: O(200) = O(1).
 */
app.get('/api/audit/:company', (req, res) => {
  const { company } = req.params;
  if (!validateCollection(company)) {
    return res.status(400).json({ error: 'Invalid company' });
  }
  return res.json(stmts.listAudit.all(company));
});

/**
 * List records for a company & collection, deduplicating legacy unprefixed IDs.
 * Time Complexity: O(log N + M) via records_company_kind index, where M is rows returned.
 * Space Complexity: O(M) for deduplication Set and response payload.
 */
app.get('/api/:company/:kind', (req, res) => {
  const { company, kind } = req.params;
  if (!validateCollection(company, kind)) {
    return res.status(400).json({ error: 'Invalid collection' });
  }
  const rows = stmts.listRecords.all(company, kind);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    let item;
    try {
      item = JSON.parse(r.data);
    } catch {
      console.warn(`[QuoteDesk] Skipped corrupt JSON record: ${r.id}`);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const recordId = String(item.id || r.id);
    if (seen.has(recordId)) continue;
    seen.add(recordId);
    out.push({ ...item, id: recordId, updatedAt: r.updated_at });
  }
  return res.json(out);
});

/**
 * Upsert a record inside a company & collection namespace.
 * Time Complexity: O(log N) primary-key upsert + O(1) audit insert.
 * Space Complexity: O(P) where P is payload size (capped at 2 MB).
 */
app.post('/api/:company/:kind', (req, res) => {
  const { company, kind } = req.params;
  if (!validateCollection(company, kind)) {
    return res.status(400).json({ error: 'Invalid collection' });
  }
  const data = req.body;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return res.status(400).json({ error: 'Record must be a JSON object' });
  }
  const id = String(data.id || crypto.randomUUID()).trim();
  if (!SAFE_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid record id format' });
  }
  const storageId = `${company}:${kind}:${id}`;
  const now = new Date().toISOString();
  const serialized = JSON.stringify({ ...data, id });
  stmts.upsertRecord.run(storageId, company, kind, serialized, now);
  stmts.insertAudit.run(company, `${kind}.save`, id, now);
  return res.json({ ok: true, id, updatedAt: now });
});

/**
 * Delete a record (supports both namespaced and legacy unprefixed IDs).
 * Time Complexity: O(log N). Space Complexity: O(1).
 */
app.delete('/api/:company/:kind/:id', (req, res) => {
  const { company, kind, id } = req.params;
  if (!validateCollection(company, kind)) {
    return res.status(400).json({ error: 'Invalid collection' });
  }
  if (!SAFE_ID_RE.test(String(id || ''))) {
    return res.status(400).json({ error: 'Invalid record id format' });
  }
  const result = stmts.deleteRecord.run(company, kind, `${company}:${kind}:${id}`, id);
  stmts.insertAudit.run(company, `${kind}.delete`, id, new Date().toISOString());
  return res.json({ ok: true, deleted: result.changes });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Static PWA assets & SPA fallback.
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Malformed JSON & fallback error handler (never leaks stack traces).
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload exceeds 2 MB limit' });
  }
  console.error('[QuoteDesk] Server error:', err?.message || err);
  return res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(PORT, () => {
  console.log(`QuoteDesk running at http://localhost:${PORT}`);
});

function shutdown() {
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore close errors on exit
    }
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
