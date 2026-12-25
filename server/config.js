'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.join(__dirname, '..');
const ENV_FILE = path.join(ROOT_DIR, '.env');
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PLACEHOLDER_TOKENS = new Set([
  'replace-with-a-long-random-secret',
  'change-me',
  'changeme',
  'secret',
  'your-secret-here',
  'use-a-long-random-secret',
  'todo'
]);

/**
 * Loads key=value pairs from a local .env file without overriding existing process.env.
 * Zero-dependency, safe against prototype pollution and quoted values.
 * Time Complexity: O(L) where L is the number of lines in .env.
 * Space Complexity: O(L).
 * @param {string} filePath
 */
function loadDotEnv(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key) || DANGEROUS_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

/**
 * Checks if a configured secret is missing or matches a known placeholder string.
 * Time Complexity: O(1). Space Complexity: O(1).
 * @param {string} val
 * @returns {boolean}
 */
function isPlaceholderSecret(val) {
  const s = String(val || '').trim().toLowerCase();
  return !s || PLACEHOLDER_TOKENS.has(s) || s.startsWith('replace-with-') || s.startsWith('your-');
}

/**
 * Parses TRUST_PROXY safely without blindly allowing spoofed forwarded headers.
 * Time Complexity: O(1). Space Complexity: O(1).
 * @param {string | undefined} raw
 * @returns {boolean | number | string[]}
 */
function parseTrustProxy(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'false' || s === '0') return false;
  if (s === 'true') return 1; // Cap at single proxy hop when boolean 'true' is passed.
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= 10 ? n : 1;
  }
  return s.split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * Parses comma-separated strict origin allow-list (never permits wildcard '*').
 * Time Complexity: O(K) where K is configured origins. Space Complexity: O(K).
 * @param {string | undefined} raw
 * @returns {Set<string>}
 */
function parseCorsOrigins(raw) {
  const out = new Set();
  for (const part of String(raw || '').split(',')) {
    const candidate = part.trim().replace(/\/+$/, '');
    if (!candidate || candidate === '*') continue;
    try {
      const u = new URL(candidate);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        out.add(u.origin);
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return out;
}

/**
 * Builds and validates immutable application configuration.
 * Time Complexity: O(L + K). Space Complexity: O(K).
 */
function loadConfig() {
  loadDotEnv(ENV_FILE);

  const nodeEnv = String(process.env.NODE_ENV || 'development').trim().toLowerCase();
  const isProd = nodeEnv === 'production';
  const portRaw = Number(process.env.PORT);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 3000;
  const host = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

  const dbFileEnv = String(process.env.DB_FILE || '').trim();
  const dbFile = dbFileEnv
    ? path.resolve(ROOT_DIR, dbFileEnv)
    : path.join(__dirname, 'quotedesk.sqlite');

  const databaseUrl = String(process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || '').trim();
  if (databaseUrl && !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    throw new Error('SUPABASE_DB_URL / DATABASE_URL must be a valid postgres:// or postgresql:// connection string.');
  }
  const dbSslRejectUnauthorized = !['false', '0'].includes(
    String(process.env.DB_SSL_REJECT_UNAUTHORIZED || 'true').trim().toLowerCase()
  );
  const dbSslForce = ['true', '1'].includes(String(process.env.DB_SSL_FORCE || '').trim().toLowerCase());
  const dbPoolMax = Math.max(2, Math.min(50, Number(process.env.DB_POOL_MAX) || 15));

  const allowApiToken = ['true', '1'].includes(String(process.env.ALLOW_API_TOKEN || '').trim().toLowerCase());
  const rawApiToken = String(process.env.QUOTEDESK_TOKEN || '').trim();
  let apiToken = '';
  if (rawApiToken) {
    if (isProd && !allowApiToken) {
      console.warn(
        '[QuoteDesk] Security notice: QUOTEDESK_TOKEN is disabled by default in production. Set ALLOW_API_TOKEN=true only if explicitly required.'
      );
    } else if (isPlaceholderSecret(rawApiToken)) {
      console.warn('[QuoteDesk] Warning: QUOTEDESK_TOKEN uses a placeholder value and is disabled.');
    } else if (rawApiToken.length < 24) {
      if (isProd) {
        throw new Error('QUOTEDESK_TOKEN must be at least 24 characters long in production.');
      }
      console.warn('[QuoteDesk] Warning: QUOTEDESK_TOKEN is shorter than 24 characters; use a stronger secret.');
      apiToken = rawApiToken;
    } else {
      apiToken = rawApiToken;
    }
  }

  const rawJwtSecret = String(process.env.JWT_SECRET || '').trim();
  const allowDbJwtSecret = ['true', '1'].includes(String(process.env.ALLOW_DB_JWT_SECRET || '').trim().toLowerCase());
  let jwtSecret = '';
  if (rawJwtSecret) {
    if (isPlaceholderSecret(rawJwtSecret) || rawJwtSecret.length < 32) {
      throw new Error('JWT_SECRET must be a non-placeholder secret of at least 32 characters.');
    }
    jwtSecret = rawJwtSecret;
  } else if (isProd && !allowDbJwtSecret) {
    throw new Error(
      'JWT_SECRET environment variable is required in production (min 32 random chars). ' +
        'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"'
    );
  }

  // Fix: properly parse 'always' / 'true' / 'never' / 'false' / 'auto' (default 'always' in prod).
  const rawCookieSecure = String(process.env.COOKIE_SECURE || (isProd ? 'always' : 'auto')).trim().toLowerCase();
  const cookieSecureMode =
    rawCookieSecure === 'true' || rawCookieSecure === 'always'
      ? 'always'
      : rawCookieSecure === 'false' || rawCookieSecure === 'never'
      ? 'never'
      : 'auto';

  // Fail-closed in production: public first-owner setup is DISABLED by default when NODE_ENV=production.
  const rawOpenSetup = process.env.ALLOW_OPEN_SETUP;
  const allowOpenSetup =
    rawOpenSetup === undefined || rawOpenSetup === ''
      ? !isProd
      : ['true', '1'].includes(String(rawOpenSetup).trim().toLowerCase());

  if (apiToken && isProd) {
    console.warn(
      '[QuoteDesk] Security warning: QUOTEDESK_TOKEN grants owner-level access across both companies. Keep it strictly server-side and unset unless needed for headless automation.'
    );
  }

  const seedAdminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const seedAdminPassword = String(process.env.ADMIN_PASSWORD || '');
  const seedAdminName = String(process.env.ADMIN_NAME || 'Workspace Owner').trim();

  const auditRetentionRows = Math.max(
    500,
    Math.min(200000, Number(process.env.AUDIT_RETENTION_ROWS) || 20000)
  );

  return Object.freeze({
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, 'public'),
    nodeEnv,
    isProd,
    port,
    host,
    dbFile,
    databaseUrl,
    dbSslRejectUnauthorized,
    dbSslForce,
    dbPoolMax,
    apiToken,
    jwtSecret,
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    corsOrigins: parseCorsOrigins(process.env.CORS_ORIGIN),
    cookieSecureMode,
    allowOpenSetup,
    seedAdminEmail,
    seedAdminPassword,
    seedAdminName,
    accessTokenTtlSec: 15 * 60, // 15 minutes
    refreshTokenTtlSec: 30 * 24 * 60 * 60, // 30 days
    auditRetentionRows
  });
}

module.exports = {
  loadConfig,
  isPlaceholderSecret,
  VALID_COMPANIES: new Set(['alliance', 'green-gallery']),
  ALL_COMPANIES: Object.freeze(['alliance', 'green-gallery']),
  VALID_KINDS: new Set(['quotes', 'clients', 'products', 'settings']),
  VALID_ROLES: new Set(['owner', 'admin', 'editor', 'viewer']),
  VALID_STATUSES: new Set(['Pending', 'Sent', 'Accepted', 'Rejected', 'Expired'])
};
