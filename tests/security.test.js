'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;
const API_TOKEN = 'test-machine-token-' + crypto.randomBytes(16).toString('hex');
const JWT_SECRET = crypto.randomBytes(40).toString('base64url');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'quotedesk-sec-'));
const DB_FILE = path.join(TMP_DIR, 'test.sqlite');

let serverProc;

async function waitForServer(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/api/ready`);
      if (r.ok) return;
    } catch {
      // Wait for boot
    }
    await new Promise((res) => setTimeout(res, 120));
  }
  throw new Error('Server failed to start in time');
}

function parseSetCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const map = {};
  for (const raw of list) {
    const first = raw.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
  return map;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function authHeaders(jar, extra = {}) {
  const h = { Cookie: cookieHeader(jar), ...extra };
  if (jar.qd_csrf) h['X-CSRF-Token'] = jar.qd_csrf;
  return h;
}

async function loginAs(email, password) {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.accessToken, undefined, 'JWT must NEVER be exposed in login JSON body');
  assert.equal(body.csrfToken, undefined, 'CSRF token must only be in cookie');
  const jar = parseSetCookies(r);
  assert.ok(jar.qd_access, 'HttpOnly qd_access cookie must be set');
  assert.ok(jar.qd_refresh, 'HttpOnly qd_refresh cookie must be set');
  assert.ok(jar.qd_csrf, 'qd_csrf cookie must be set');
  return { jar, user: body.user };
}

function forgeJwt(payload, secret = 'wrong-secret', header = { alg: 'HS256', typ: 'JWT' }) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig =
    header.alg === 'none'
      ? ''
      : crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

test.before(async () => {
  serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DB_FILE,
      QUOTEDESK_TOKEN: API_TOKEN,
      JWT_SECRET,
      COOKIE_SECURE: 'never',
      ALLOW_OPEN_SETUP: 'true',
      NODE_ENV: 'test'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(BASE);
});

test.after(async () => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
    await new Promise((resolve) => serverProc.once('exit', resolve));
  }
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    // Ignore Windows temp cleanup race
  }
});

let ownerJar = {};
let editorJar = {};
let viewerJar = {};

test('1. Security headers, health, readiness, and dotfile denial', async () => {
  const r = await fetch(`${BASE}/api/health`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.authModes.setupRequired, true);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.ok(r.headers.get('content-security-policy')?.includes("script-src 'self'"));
  assert.ok(r.headers.get('content-security-policy')?.includes("object-src 'none'"));
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.ok(r.headers.get('x-request-id'));
  assert.ok(r.headers.get('cache-control')?.includes('no-store'));

  const dot = await fetch(`${BASE}/.env`);
  assert.equal(dot.status, 404);
  const trav = await fetch(`${BASE}/..%2fserver%2findex.js`);
  assert.ok([400, 403, 404].includes(trav.status));
});

test('2. Unauthenticated & forged JWT attacks (alg:none, wrong secret, expired)', async () => {
  const r0 = await fetch(`${BASE}/api/alliance/quotes`);
  assert.equal(r0.status, 401);

  const now = Math.floor(Date.now() / 1000);
  const algNone = forgeJwt(
    { iss: 'quotedesk', aud: 'quotedesk-app', typ: 'access', jti: '1', sub: 'x', tv: 1, iat: now, nbf: now - 5, exp: now + 300 },
    '',
    { alg: 'none', typ: 'JWT' }
  );
  assert.equal(
    (await fetch(`${BASE}/api/alliance/quotes`, { headers: { Cookie: `qd_access=${algNone}` } })).status,
    401
  );

  const wrongSig = forgeJwt(
    { iss: 'quotedesk', aud: 'quotedesk-app', typ: 'access', jti: '2', sub: 'x', tv: 1, iat: now, nbf: now - 5, exp: now + 300 },
    'attacker-secret'
  );
  assert.equal(
    (await fetch(`${BASE}/api/alliance/quotes`, { headers: { Cookie: `qd_access=${wrongSig}` } })).status,
    401
  );

  const expired = forgeJwt(
    { iss: 'quotedesk', aud: 'quotedesk-app', typ: 'access', jti: '3', sub: 'x', tv: 1, iat: now - 600, nbf: now - 600, exp: now - 10 },
    JWT_SECRET
  );
  assert.equal(
    (await fetch(`${BASE}/api/alliance/quotes`, { headers: { Cookie: `qd_access=${expired}` } })).status,
    401
  );
});

test('3. First-run owner setup race condition, weak password rejection & no JWT in JSON', async () => {
  const weak = await fetch(`${BASE}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Owner', email: 'owner@quotedesk.test', password: 'short' })
  });
  assert.equal(weak.status, 400);

  // Fire two setup requests concurrently; exactly one must win (201) and one must fail (403).
  const [a, b] = await Promise.all([
    fetch(`${BASE}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Owner A', email: 'owner@quotedesk.test', password: 'StrongOwnerPassword#2026' })
    }),
    fetch(`${BASE}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Attacker B', email: 'attacker@quotedesk.test', password: 'StrongAttackerPassword#2026' })
    })
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 403]);
  const winner = a.status === 201 ? a : b;
  const winData = await winner.json();
  assert.equal(winData.accessToken, undefined, 'Setup response must not expose JWT in JSON body');
  assert.equal(winData.user.role, 'owner');
  assert.equal(winData.user.password_hash, undefined);

  const pw = winData.user.email.startsWith('owner@')
    ? 'StrongOwnerPassword#2026'
    : 'StrongAttackerPassword#2026';
  const session = await loginAs(winData.user.email, pw);
  ownerJar = session.jar;
});

test('4. CSRF protection blocks cookie-authenticated mutation without matching X-CSRF-Token', async () => {
  const noCsrf = await fetch(`${BASE}/api/alliance/clients`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(ownerJar) },
    body: JSON.stringify({ id: 'csrf-test', companyName: 'Should Fail' })
  });
  assert.equal(noCsrf.status, 403);

  const evilOrigin = await fetch(`${BASE}/api/alliance/clients`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json', Origin: 'https://evil-attacker.example' }),
    body: JSON.stringify({ id: 'csrf-test', companyName: 'Should Fail' })
  });
  assert.equal(evilOrigin.status, 403);

  const valid = await fetch(`${BASE}/api/alliance/clients`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 'csrf-ok', companyName: 'Legit Client' })
  });
  assert.equal(valid.status, 200);
});

test('5. Refresh token rotation & reuse attack triggers family revocation (cookie-only)', async () => {
  const oldRefresh = ownerJar.qd_refresh;
  const rot1 = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: authHeaders(ownerJar)
  });
  assert.equal(rot1.status, 200);
  const rotBody = await rot1.json();
  assert.equal(rotBody.accessToken, undefined, 'Refresh response must not expose JWT in JSON body');
  const c1 = parseSetCookies(rot1);
  assert.notEqual(c1.qd_refresh, oldRefresh);

  // Replay the OLD refresh token — server must detect reuse & revoke the entire family!
  const replay = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `qd_refresh=${oldRefresh}; qd_csrf=${ownerJar.qd_csrf}`, 'X-CSRF-Token': ownerJar.qd_csrf }
  });
  assert.equal(replay.status, 401);

  // Now even the NEW refresh token in the compromised family must be revoked!
  const afterReuse = await fetch(`${BASE}/api/auth/refresh`, {
    method: 'POST',
    headers: { Cookie: `qd_refresh=${c1.qd_refresh}; qd_csrf=${c1.qd_csrf}`, 'X-CSRF-Token': c1.qd_csrf }
  });
  assert.equal(afterReuse.status, 401);
});

test('6. RBAC & strict company workspace isolation (viewer / editor / owner)', async () => {
  const edRes = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Alliance Editor',
      email: 'editor@quotedesk.test',
      password: 'EditorStrongPassword#2026',
      role: 'editor',
      companies: ['alliance']
    })
  });
  assert.equal(edRes.status, 201);

  const vwRes = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'GG Viewer',
      email: 'viewer@quotedesk.test',
      password: 'ViewerStrongPassword#2026',
      role: 'viewer',
      companies: ['green-gallery']
    })
  });
  assert.equal(vwRes.status, 201);

  editorJar = (await loginAs('editor@quotedesk.test', 'EditorStrongPassword#2026')).jar;
  viewerJar = (await loginAs('viewer@quotedesk.test', 'ViewerStrongPassword#2026')).jar;

  // Editor cannot access green-gallery or audit logs or user management or company settings writes.
  assert.equal((await fetch(`${BASE}/api/green-gallery/quotes`, { headers: authHeaders(editorJar) })).status, 403);
  assert.equal((await fetch(`${BASE}/api/audit/alliance`, { headers: authHeaders(editorJar) })).status, 403);
  assert.equal((await fetch(`${BASE}/api/auth/users`, { headers: authHeaders(editorJar) })).status, 403);
  assert.equal(
    (await fetch(`${BASE}/api/alliance/settings`, {
      method: 'POST',
      headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: 'company-settings', name: 'Hacked' })
    })).status,
    403
  );

  // Viewer cannot write or delete quotes in green-gallery, and cannot read alliance.
  assert.equal((await fetch(`${BASE}/api/alliance/quotes`, { headers: authHeaders(viewerJar) })).status, 403);
  assert.equal((await fetch(`${BASE}/api/green-gallery/quotes`, { headers: authHeaders(viewerJar) })).status, 200);
  assert.equal(
    (await fetch(`${BASE}/api/green-gallery/quotes`, {
      method: 'POST',
      headers: authHeaders(viewerJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: 'Q-NO', clientCompany: 'Nope' })
    })).status,
    403
  );
});

test('7. Server recalculates tampered totals, blocks SVG XSS, strips __proto__, guards CSV formulas', async () => {
  const maliciousQuote = JSON.parse(
    '{"id":"ALL-SEC-001","clientCompany":" =CMD|\' /C calc\'!A0","__proto__":{"polluted":true},"items":[{"name":"Item","qty":2,"rate":100,"discount":10,"gst":18,"image":"data:image/svg+xml;base64,PHN2Zy8+"}],"extra":10,"roundoff":-0.4,"overallDiscount":10,"total":1,"tax":0,"isAdmin":true}'
  );

  const saveRes = await fetch(`${BASE}/api/alliance/quotes`, {
    method: 'POST',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(maliciousQuote)
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.ok(Math.abs(saved.record.total - 200.76) < 1e-6);
  assert.ok(Math.abs(saved.record.tax - 29.16) < 1e-6);
  assert.equal(saved.record.items[0].image, undefined);
  assert.equal(saved.record.isAdmin, undefined);
  assert.equal(({}).polluted, undefined);

  const csvRes = await fetch(`${BASE}/api/alliance/quotes/export.csv`, {
    headers: authHeaders(editorJar)
  });
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes('"\'=CMD|'));
  const { csvCell } = require('../server/validators');
  assert.equal(csvCell('  =CMD|x'), '"\'  =CMD|x"');
});

test('8. Atomic batch sync, optimistic concurrency (409), and soft-delete tombstones', async () => {
  const conflict = await fetch(`${BASE}/api/alliance/quotes/ALL-SEC-001`, {
    method: 'PUT',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json', 'If-Match': '"999"' }),
    body: JSON.stringify({ clientCompany: 'Stale Write', items: [] })
  });
  assert.equal(conflict.status, 409);

  const syncRes = await fetch(`${BASE}/api/alliance/sync`, {
    method: 'POST',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      changes: {
        quotes: [{ id: 'ALL-SYNC-1', clientCompany: 'Sync Corp', items: [{ name: 'Desk', qty: 1, rate: 500, gst: 18 }] }],
        clients: [{ id: 'cli-1', companyName: 'Sync Corp' }]
      },
      deletes: [{ kind: 'quotes', id: 'ALL-SEC-001' }]
    })
  });
  assert.equal(syncRes.status, 200);
  const syncData = await syncRes.json();
  assert.equal(syncData.applied.quotes.length, 1);
  assert.equal(syncData.deleted.length, 1);
  assert.equal(syncData.deleted[0].id, 'ALL-SEC-001');

  const listRes = await fetch(`${BASE}/api/alliance/quotes`, {
    headers: authHeaders(editorJar)
  });
  const list = await listRes.json();
  assert.ok(!list.some((q) => q.id === 'ALL-SEC-001'));
  assert.ok(list.some((q) => q.id === 'ALL-SYNC-1' && q.total === 590));
});

test('9. SQLi / path traversal IDs / malformed JSON / invalid collections rejected', async () => {
  const sqli = await fetch(`${BASE}/api/alliance/quotes/${encodeURIComponent("' OR 1=1 --")}`, {
    headers: authHeaders(editorJar)
  });
  assert.equal(sqli.status, 400);

  const dotId = await fetch(`${BASE}/api/alliance/quotes`, {
    method: 'POST',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: '..', clientCompany: 'Dot Traversal' })
  });
  assert.equal(dotId.status, 400);

  const badJson = await fetch(`${BASE}/api/alliance/quotes`, {
    method: 'POST',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
    body: '{bad-json'
  });
  assert.equal(badJson.status, 400);

  const badKind = await fetch(`${BASE}/api/alliance/users`, {
    headers: authHeaders(ownerJar)
  });
  assert.equal(badKind.status, 400);
});

test('10. Cross-company admin isolation & privilege escalation attacks blocked', async () => {
  const allAdminRes = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Alliance Admin',
      email: 'alliance-admin@quotedesk.test',
      password: 'AllianceAdminPassword#2026',
      role: 'admin',
      companies: ['alliance']
    })
  });
  assert.equal(allAdminRes.status, 201);
  const allAdmin = await allAdminRes.json();

  const ggEditorRes = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'GG Editor',
      email: 'gg-editor@quotedesk.test',
      password: 'GgEditorPassword#2026',
      role: 'editor',
      companies: ['green-gallery']
    })
  });
  assert.equal(ggEditorRes.status, 201);
  const ggEditor = await ggEditorRes.json();

  const dualEditorRes = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(ownerJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Dual Editor',
      email: 'dual-editor@quotedesk.test',
      password: 'DualEditorPassword#2026',
      role: 'editor',
      companies: ['alliance', 'green-gallery']
    })
  });
  assert.equal(dualEditorRes.status, 201);
  const dualEditor = await dualEditorRes.json();

  const adminJar = (await loginAs('alliance-admin@quotedesk.test', 'AllianceAdminPassword#2026')).jar;

  // 1) GET /api/auth/users must NOT leak Green Gallery users, dual-company users, admins, or owners!
  const listRes = await fetch(`${BASE}/api/auth/users`, { headers: authHeaders(adminJar) });
  assert.equal(listRes.status, 200);
  const visible = await listRes.json();
  assert.ok(!visible.some((u) => u.email === 'gg-editor@quotedesk.test'));
  assert.ok(!visible.some((u) => u.email === 'dual-editor@quotedesk.test'));
  assert.ok(!visible.some((u) => u.role === 'owner'));
  assert.ok(visible.some((u) => u.email === 'editor@quotedesk.test'));

  // 2) Alliance Admin CANNOT create a user in Green Gallery.
  assert.equal(
    (await fetch(`${BASE}/api/auth/users`, {
      method: 'POST',
      headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: 'Rogue',
        email: 'rogue-gg@quotedesk.test',
        password: 'RoguePassword#2026',
        role: 'editor',
        companies: ['green-gallery']
      })
    })).status,
    403
  );

  // 3) Alliance Admin CANNOT create an admin or owner account.
  for (const role of ['admin', 'owner']) {
    assert.equal(
      (await fetch(`${BASE}/api/auth/users`, {
        method: 'POST',
        headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: 'Escalate',
          email: `esc-${role}@quotedesk.test`,
          password: 'EscalatePassword#2026',
          role,
          companies: ['alliance']
        })
      })).status,
      403
    );
  }

  // 4) Alliance Admin CANNOT modify/deactivate/reset password of GG user, dual user, or self-promote.
  assert.equal(
    (await fetch(`${BASE}/api/auth/users/${ggEditor.id}`, {
      method: 'PATCH',
      headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ active: false })
    })).status,
    403
  );
  assert.equal(
    (await fetch(`${BASE}/api/auth/users/${dualEditor.id}`, {
      method: 'PATCH',
      headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ active: false })
    })).status,
    403
  );
  assert.equal(
    (await fetch(`${BASE}/api/auth/users/${ggEditor.id}/reset-password`, {
      method: 'POST',
      headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ newPassword: 'HijackedPassword#2026' })
    })).status,
    403
  );
  assert.equal(
    (await fetch(`${BASE}/api/auth/users/${allAdmin.id}`, {
      method: 'PATCH',
      headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ role: 'owner' })
    })).status,
    403
  );

  // 5) Alliance Admin CANNOT read /api/audit/system or /api/audit/green-gallery, CAN read /api/audit/alliance.
  assert.equal((await fetch(`${BASE}/api/audit/system`, { headers: authHeaders(adminJar) })).status, 403);
  assert.equal((await fetch(`${BASE}/api/audit/green-gallery`, { headers: authHeaders(adminJar) })).status, 403);
  assert.equal((await fetch(`${BASE}/api/audit/alliance`, { headers: authHeaders(adminJar) })).status, 200);
  assert.equal((await fetch(`${BASE}/api/audit/system`, { headers: authHeaders(ownerJar) })).status, 200);

  // 6) Alliance Admin CAN create an Alliance-only viewer account.
  const okCreate = await fetch(`${BASE}/api/auth/users`, {
    method: 'POST',
    headers: authHeaders(adminJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Alliance Viewer',
      email: 'all-viewer@quotedesk.test',
      password: 'AllianceViewerPassword#2026',
      role: 'viewer',
      companies: ['alliance']
    })
  });
  assert.equal(okCreate.status, 201);
});

test('11. Deep nesting JSON bomb rejected (400)', async () => {
  let payload = { leaf: 'x' };
  for (let i = 0; i < 16; i++) payload = { nested: payload };
  const r = await fetch(`${BASE}/api/alliance/quotes`, {
    method: 'POST',
    headers: authHeaders(editorJar, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ id: 'BOMB-1', custom: payload })
  });
  assert.equal(r.status, 400);
});

test('12. Production config fails closed: requires JWT_SECRET, disables open setup & QUOTEDESK_TOKEN, parses COOKIE_SECURE=always', () => {
  const cfgPath = path.join(__dirname, '..', 'server', 'config.js');

  assert.throws(() => {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(cfgPath)}).loadConfig()`], {
      env: { ...process.env, NODE_ENV: 'production', JWT_SECRET: '', ALLOW_DB_JWT_SECRET: '' },
      stdio: 'pipe'
    });
  });

  const out = execFileSync(
    process.execPath,
    [
      '-e',
      `const c = require(${JSON.stringify(cfgPath)}).loadConfig(); console.log(JSON.stringify({ allowOpenSetup: c.allowOpenSetup, cookieSecureMode: c.cookieSecureMode, apiTokenDisabled: c.apiToken === '' }));`
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        JWT_SECRET: crypto.randomBytes(40).toString('base64url'),
        QUOTEDESK_TOKEN: 'some-global-machine-token-that-must-be-ignored-in-prod',
        ALLOW_API_TOKEN: '',
        ALLOW_OPEN_SETUP: '',
        COOKIE_SECURE: 'always'
      },
      encoding: 'utf8'
    }
  );
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.allowOpenSetup, false);
  assert.equal(parsed.cookieSecureMode, 'always');
  assert.equal(parsed.apiTokenDisabled, true);
});

test('13. CLI owner provisioning creates owner with ALLOW_OPEN_SETUP=false', () => {
  const provDb = path.join(TMP_DIR, 'provision.sqlite');
  const scriptPath = path.join(__dirname, '..', 'server', 'provision-owner.js');
  const out = execFileSync(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DB_FILE: provDb,
      JWT_SECRET: crypto.randomBytes(40).toString('base64url'),
      ALLOW_OPEN_SETUP: 'false',
      ADMIN_EMAIL: 'boss@alliance.internal',
      ADMIN_PASSWORD: 'UltraStrongBossPassword#2026',
      ADMIN_NAME: 'Boss'
    },
    encoding: 'utf8'
  });
  assert.ok(out.includes('Super Owner account created: boss@alliance.internal'));
});

test('14. Frontend zero-persistence policy: purges browser storage, keeps data memory-only, checks server logout', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(!appSrc.includes('id="apiToken"'), 'Browser UI must not prompt for owner-level API token');
  const setCalls = [...appSrc.matchAll(/localStorage\.setItem\(([^,]+),/g)].map((m) => m[1].trim());
  assert.ok(setCalls.every((arg) => arg === 'API_URL_KEY'), `Only API_URL_KEY may be written to localStorage, found: ${setCalls.join(', ')}`);
  assert.ok(!appSrc.includes("localStorage.setItem('quotedesk-v1'"), 'Business data must NEVER be written to localStorage');
  assert.ok(appSrc.includes('LEGACY_KEYS'), 'Must purge all legacy storage keys on load');
  assert.ok(appSrc.includes('applyAuthenticatedUserIsolation('), 'Must isolate local business data across account changes');
  assert.ok(appSrc.includes('wipeLocalBusinessData('), 'Must wipe local business cache on logout');
  assert.ok(appSrc.includes('serverConfirmed = r.ok'), 'Must distinguish server-confirmed logout from local-only cleanup');
});

test('15. Brute-force login lockout triggers 429', async () => {
  let saw429 = false;
  for (let i = 0; i < 14; i++) {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'victim@quotedesk.test', password: `wrong-pass-${i}-123` })
    });
    if (r.status === 429) {
      saw429 = true;
      break;
    }
    assert.equal(r.status, 401);
  }
  assert.equal(saw429, true, 'Repeated failed logins must trigger HTTP 429 lockout');
});
