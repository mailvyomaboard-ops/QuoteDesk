'use strict';

const crypto = require('crypto');
const helmet = require('helmet');
const { ALL_COMPANIES, VALID_COMPANIES } = require('./config');

// Scrypt parameters balanced for strong brute-force resistance and responsive API latency.
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MAX_CONCURRENT_SCRYPT = 8;

const JWT_ISSUER = 'quotedesk';
const JWT_AUDIENCE = 'quotedesk-app';
const SAFE_REQ_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/;

let activeScryptOps = 0;

/**
 * Runs crypto.scrypt with a strict concurrency cap to prevent CPU/RAM exhaustion DoS.
 * Time Complexity: O(N * r * p) bounded by libuv worker pool and concurrency cap.
 * Space Complexity: O(N * r) per active hash operation.
 */
function runScrypt(password, salt, N = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P) {
  if (activeScryptOps >= MAX_CONCURRENT_SCRYPT) {
    const err = new Error('Authentication service busy. Please retry shortly.');
    err.statusCode = 503;
    return Promise.reject(err);
  }
  activeScryptOps += 1;
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      SCRYPT_KEYLEN,
      { N, r, p, maxmem: SCRYPT_MAXMEM },
      (err, derivedKey) => {
        activeScryptOps = Math.max(0, activeScryptOps - 1);
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

/**
 * Hashes a plaintext password with a unique 16-byte random salt via scrypt.
 * Format: scrypt$N$r$p$<salt_b64url>$<hash_b64url>
 * Time Complexity: O(N * r * p). Space Complexity: O(N * r).
 * @param {string} password
 * @returns {Promise<string>}
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await runScrypt(String(password), salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

// Pre-generated dummy hash for constant-path verification when email does not exist.
const DUMMY_SALT = crypto.randomBytes(16);
const DUMMY_HASH = crypto.scryptSync('quotedesk-timing-pad-not-a-password', DUMMY_SALT, SCRYPT_KEYLEN, {
  N: SCRYPT_N,
  r: SCRYPT_R,
  p: SCRYPT_P,
  maxmem: SCRYPT_MAXMEM
});
const DUMMY_STORED_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${DUMMY_SALT.toString('base64url')}$${DUMMY_HASH.toString('base64url')}`;

/**
 * Verifies a password against a stored scrypt hash using constant-time comparison.
 * Time Complexity: O(N * r * p). Space Complexity: O(N * r).
 * @param {string} password
 * @param {string | null | undefined} stored
 * @returns {Promise<boolean>}
 */
async function verifyPassword(password, stored) {
  const candidate = String(password || '');
  const hashStr = stored || DUMMY_STORED_HASH;
  const parts = String(hashStr).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    await runScrypt(candidate, DUMMY_SALT);
    return false;
  }
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 1024 || N > 131072) {
    return false;
  }
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (salt.length < 16 || expected.length !== SCRYPT_KEYLEN) {
    return false;
  }
  const actual = await runScrypt(candidate, salt, N, r, p);
  const ok = crypto.timingSafeEqual(actual, expected);
  return stored ? ok : false;
}

/**
 * Computes fixed-length SHA-256 hex digest for opaque tokens (refresh tokens / API keys).
 * Time Complexity: O(L) where L is token length (small constant). Space Complexity: O(1).
 */
function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest('hex');
}

function sha256Buf(raw) {
  return crypto.createHash('sha256').update(String(raw || ''), 'utf8').digest();
}

/**
 * Constant-time string comparison via SHA-256 digests so length is never leaked.
 * Time Complexity: O(1) fixed 32-byte digest compare. Space Complexity: O(1).
 */
function safeEqualString(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function base64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

/**
 * Signs a strict HS256 JWT access token using Node's built-in HMAC-SHA256.
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function signAccessJwt(user, secret, ttlSec) {
  const nowSec = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID();
  const headerB64 = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = base64UrlJson({
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    typ: 'access',
    jti,
    sub: user.id,
    role: user.role,
    tv: Number(user.token_version ?? user.tokenVersion ?? 1),
    iat: nowSec,
    nbf: nowSec - 5,
    exp: nowSec + ttlSec
  });
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return {
    token: `${signingInput}.${sigB64}`,
    jti,
    expiresAt: new Date((nowSec + ttlSec) * 1000).toISOString()
  };
}

/**
 * Verifies an HS256 JWT access token strictly (pins alg=HS256, checks signature, iss, aud, typ, exp, nbf).
 * Time Complexity: O(1). Space Complexity: O(1).
 * @returns {object | null}
 */
function verifyAccessJwt(token, secret) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest();
  let actualSig;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;
  if (!payload || payload.iss !== JWT_ISSUER || payload.aud !== JWT_AUDIENCE || payload.typ !== 'access') {
    return null;
  }
  if (!payload.sub || !payload.jti || !Number.isFinite(payload.exp) || !Number.isFinite(payload.nbf)) {
    return null;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec >= payload.exp || nowSec < payload.nbf) return null;
  return payload;
}

/**
 * Generates an opaque 256-bit CSPRNG token (for refresh tokens and CSRF tokens).
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Parses the Cookie header safely into a null-prototype map.
 * Time Complexity: O(L) where L is Cookie header length. Space Complexity: O(C) cookies.
 */
function parseCookies(header) {
  const out = Object.create(null);
  const raw = String(header || '');
  if (!raw) return out;
  const pairs = raw.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const k = pair.slice(0, idx).trim();
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    let v = pair.slice(idx + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {
      // Keep raw value if percent-decoding fails.
    }
    out[k] = v;
  }
  return out;
}

function shouldUseSecureCookie(req, config) {
  if (config.cookieSecureMode === 'always') return true;
  if (config.cookieSecureMode === 'never') return false;
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(config.trustProxy) && proto === 'https';
}

function formatCookie(name, value, opts) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${opts.path || '/'}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

function setAuthCookies(res, req, config, { accessToken, refreshToken, csrfToken }) {
  const secure = shouldUseSecureCookie(req, config);
  const cookies = [];
  if (accessToken) {
    cookies.push(
      formatCookie('qd_access', accessToken, {
        path: '/api',
        maxAge: config.accessTokenTtlSec,
        httpOnly: true,
        sameSite: 'Strict',
        secure
      })
    );
  }
  if (refreshToken) {
    cookies.push(
      formatCookie('qd_refresh', refreshToken, {
        path: '/api/auth',
        maxAge: config.refreshTokenTtlSec,
        httpOnly: true,
        sameSite: 'Strict',
        secure
      })
    );
  }
  if (csrfToken) {
    cookies.push(
      formatCookie('qd_csrf', csrfToken, {
        path: '/',
        maxAge: config.refreshTokenTtlSec,
        httpOnly: false,
        sameSite: 'Strict',
        secure
      })
    );
  }
  res.setHeader('Set-Cookie', cookies);
}

function clearAuthCookies(res, req, config) {
  const secure = shouldUseSecureCookie(req, config);
  res.setHeader('Set-Cookie', [
    formatCookie('qd_access', '', { path: '/api', maxAge: 0, httpOnly: true, sameSite: 'Strict', secure }),
    formatCookie('qd_refresh', '', { path: '/api/auth', maxAge: 0, httpOnly: true, sameSite: 'Strict', secure }),
    formatCookie('qd_csrf', '', { path: '/', maxAge: 0, httpOnly: false, sameSite: 'Strict', secure })
  ]);
}

/**
 * Bounded O(1) fixed-window rate limiter.
 * Time Complexity: O(1) amortized per request.
 * Space Complexity: O(min(K, maxBuckets)).
 */
function createRateLimiter({ max, windowMs, maxBuckets = 5000 }) {
  const buckets = new Map();

  function prune(now) {
    for (const [k, v] of buckets) {
      if (now >= v.resetAt) buckets.delete(k);
    }
    if (buckets.size > maxBuckets) {
      const overflow = buckets.size - maxBuckets;
      let removed = 0;
      for (const k of buckets.keys()) {
        buckets.delete(k);
        if (++removed >= overflow) break;
      }
    }
  }

  function middleware(req, res, next) {
    const now = Date.now();
    if (buckets.size > maxBuckets) prune(now);
    const key = String(req.ip || req.socket?.remoteAddress || 'unknown');
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'Rate limit exceeded. Please slow down and retry.',
        retryAfterSec
      });
    }
    return next();
  }

  middleware.reset = () => buckets.clear();
  return middleware;
}

/**
 * Tracks failed login / bearer-token attempts by IP AND account identifier.
 * Time Complexity: O(1) amortized. Space Complexity: O(K) capped at 5000.
 */
function createLockoutTracker({ maxFailures = 10, windowMs = 15 * 60 * 1000, maxEntries = 5000 } = {}) {
  const entries = new Map();

  function prune(now) {
    for (const [k, v] of entries) {
      if (now >= v.resetAt) entries.delete(k);
    }
    if (entries.size > maxEntries) {
      const overflow = entries.size - maxEntries;
      let removed = 0;
      for (const k of entries.keys()) {
        entries.delete(k);
        if (++removed >= overflow) break;
      }
    }
  }

  function getRetryAfter(key) {
    const now = Date.now();
    const e = entries.get(key);
    if (!e) return 0;
    if (now >= e.resetAt) {
      entries.delete(key);
      return 0;
    }
    if (e.count < maxFailures) return 0;
    return Math.max(1, Math.ceil((e.resetAt - now) / 1000));
  }

  function recordFailure(key) {
    const now = Date.now();
    if (entries.size > maxEntries) prune(now);
    let e = entries.get(key);
    if (!e || now >= e.resetAt) {
      e = { count: 0, resetAt: now + windowMs };
      entries.set(key, e);
    }
    e.count += 1;
  }

  function clear(key) {
    entries.delete(key);
  }

  return { getRetryAfter, recordFailure, clear };
}

/**
 * Attaches a sanitized correlation ID to every request and response.
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function requestIdMiddleware(req, res, next) {
  const incoming = String(req.headers['x-request-id'] || '').trim();
  req.id = SAFE_REQ_ID_RE.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
}

/**
 * Applies hardened security headers via Helmet + Permissions-Policy.
 */
function createHelmetMiddleware(config) {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", ...config.corsOrigins],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(config.cookieSecureMode === 'always' ? { upgradeInsecureRequests: [] } : {})
      }
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: config.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' }
  });
}

function permissionsPolicyMiddleware(_req, res, next) {
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'
  );
  next();
}

/**
 * Parses a user row's companies JSON safely into a Set.
 * Time Complexity: O(C) where C <= 2. Space Complexity: O(C).
 */
function parseUserCompanies(rawJson) {
  try {
    const arr = JSON.parse(rawJson || '[]');
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((c) => VALID_COMPANIES.has(c)));
  } catch {
    return new Set();
  }
}

/**
 * Serializes a safe public user object (never exposes password_hash or internal fields).
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function publicUser(row) {
  const companiesSet = row.companies instanceof Set ? row.companies : parseUserCompanies(row.companies);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    companies: [...companiesSet],
    active: Boolean(row.active),
    createdAt: row.created_at || row.createdAt || null,
    updatedAt: row.updated_at || row.updatedAt || null,
    lastLoginAt: row.last_login_at || row.lastLoginAt || null
  };
}

/**
 * Builds Zero-Trust authentication, CSRF, and RBAC middlewares bound to config & DB.
 */
function createAuthGuards({ config, dbLayer }) {
  const apiTokenHash = config.apiToken ? sha256Buf(config.apiToken) : null;
  const authLockout = createLockoutTracker({ maxFailures: 15, windowMs: 15 * 60 * 1000 });

  function getClientIp(req) {
    return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
  }

  /**
   * Validates Origin header on cookie-authenticated state-changing requests.
   * Time Complexity: O(1). Space Complexity: O(1).
   */
  function isAllowedOrigin(req) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) return true; // Non-browser clients or same-origin requests omitting Origin.
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin).origin;
    } catch {
      return false;
    }
    if (config.corsOrigins.has(parsedOrigin)) return true;
    const host = String(req.headers.host || '').trim();
    if (!host || !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(host)) return false;
    const expectedProto = shouldUseSecureCookie(req, config) ? 'https' : req.protocol || 'http';
    if (parsedOrigin === `${expectedProto}://${host}`) return true;
    // Also allow matching exact host when running locally over http vs https terminator.
    return parsedOrigin === `http://${host}` || parsedOrigin === `https://${host}`;
  }

  /**
   * Verifies double-submit CSRF token and Origin header for cookie-authenticated mutations.
   * Time Complexity: O(1). Space Complexity: O(1).
   */
  function verifyCsrf(req, res) {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'Cross-origin state-changing request rejected' });
      return false;
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = String(cookies.qd_csrf || '');
    const headerToken = String(req.headers['x-csrf-token'] || '');
    if (!cookieToken || !headerToken || !safeEqualString(cookieToken, headerToken)) {
      res.status(403).json({ error: 'Invalid or missing CSRF token' });
      return false;
    }
    return true;
  }

  /**
   * Authenticates request via either:
   *  1. Authorization: Bearer <QUOTEDESK_TOKEN> (optional machine sync token)
   *  2. Authorization: Bearer <JWT>
   *  3. HttpOnly cookie qd_access=<JWT> (enforces CSRF on mutations)
   * Time Complexity: O(log U + log R) via indexed PK lookups. Space Complexity: O(1).
   */
  async function requireAuth(req, res, next) {
    try {
      const ip = getClientIp(req);
      const retryAfter = authLockout.getRetryAfter(`bearer:${ip}`);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({
          error: 'Too many failed authentication attempts. Please retry shortly.',
          retryAfterSec: retryAfter
        });
      }

      const authHeader = String(req.headers.authorization || '').trim();
      let bearerToken = '';
      if (/^Bearer\s+/i.test(authHeader)) {
        bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      }

      // Path 1: Static machine API token (if configured and not a placeholder).
      if (bearerToken && apiTokenHash) {
        const gotBuf = sha256Buf(bearerToken);
        if (crypto.timingSafeEqual(gotBuf, apiTokenHash)) {
          authLockout.clear(`bearer:${ip}`);
          req.user = {
            id: 'api-token',
            email: 'api-token@system',
            name: 'API Sync Token',
            role: 'owner',
            companies: new Set(ALL_COMPANIES),
            authType: 'api-token'
          };
          req.authViaCookie = false;
          return next();
        }
      }

      // Path 2: Bearer JWT or HttpOnly Cookie JWT.
      let jwtToken = bearerToken;
      let viaCookie = false;
      if (!jwtToken) {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies.qd_access) {
          jwtToken = cookies.qd_access;
          viaCookie = true;
        }
      }

      if (!jwtToken) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const payload = verifyAccessJwt(jwtToken, dbLayer.jwtSecret);
      if (!payload) {
        authLockout.recordFailure(`bearer:${ip}`);
        return res.status(401).json({ error: 'Invalid or expired authentication token' });
      }

      const revoked = await dbLayer.stmts.isJtiRevoked.get(payload.jti, new Date().toISOString());
      if (revoked) {
        return res.status(401).json({ error: 'Session token has been revoked' });
      }

      const userRow = await dbLayer.stmts.getUserById.get(payload.sub);
      if (!userRow || !userRow.active) {
        return res.status(401).json({ error: 'Account inactive or not found' });
      }

      if (Number(userRow.token_version) !== Number(payload.tv)) {
        return res.status(401).json({ error: 'Session invalidated. Please sign in again.' });
      }

      if (viaCookie && !verifyCsrf(req, res)) {
        return undefined;
      }

      authLockout.clear(`bearer:${ip}`);
      req.user = {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        role: userRow.role,
        companies: parseUserCompanies(userRow.companies),
        tokenVersion: userRow.token_version,
        authType: viaCookie ? 'cookie' : 'jwt'
      };
      req.tokenClaims = payload;
      req.authViaCookie = viaCookie;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  /**
   * Role-Based Access Control guard.
   * Time Complexity: O(1) Set lookup. Space Complexity: O(1).
   */
  function requireRole(...allowedRoles) {
    const allowed = new Set(allowedRoles);
    return (req, res, next) => {
      if (!req.user || !allowed.has(req.user.role)) {
        return res.status(403).json({ error: 'Insufficient permissions for this action' });
      }
      return next();
    };
  }

  /**
   * Company workspace isolation guard.
   * Time Complexity: O(1) Set lookup. Space Complexity: O(1).
   */
  function requireCompanyAccess(req, res, next) {
    const company = String(req.params.company || '');
    if (!VALID_COMPANIES.has(company)) {
      return res.status(400).json({ error: 'Invalid company' });
    }
    if (!req.user || !req.user.companies.has(company)) {
      return res.status(403).json({ error: 'Access denied for this company workspace' });
    }
    return next();
  }

  return {
    apiTokenConfigured: Boolean(apiTokenHash),
    authLockout,
    getClientIp,
    isAllowedOrigin,
    verifyCsrf,
    requireAuth,
    requireRole,
    requireCompanyAccess
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  sha256Hex,
  sha256Buf,
  safeEqualString,
  signAccessJwt,
  verifyAccessJwt,
  generateOpaqueToken,
  parseCookies,
  shouldUseSecureCookie,
  setAuthCookies,
  clearAuthCookies,
  createRateLimiter,
  createLockoutTracker,
  requestIdMiddleware,
  createHelmetMiddleware,
  permissionsPolicyMiddleware,
  parseUserCompanies,
  publicUser,
  createAuthGuards
};
