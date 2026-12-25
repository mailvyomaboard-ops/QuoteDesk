'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { loadConfig, ALL_COMPANIES } = require('./config');
const { initDatabase } = require('./db');
const {
  hashPassword,
  requestIdMiddleware,
  createHelmetMiddleware,
  permissionsPolicyMiddleware,
  createRateLimiter,
  createAuthGuards
} = require('./security');
const { validateEmail, validatePassword } = require('./validators');
const { createAuthRouter } = require('./routes/auth');
const { createWorkspaceRouter } = require('./routes/workspace');

async function seedInitialAdminIfConfigured(config, dbLayer) {
  if (!config.seedAdminEmail || !config.seedAdminPassword) return;
  const count = Number((await dbLayer.stmts.countUsers.get())?.count || 0);
  if (count > 0) return;
  const email = validateEmail(config.seedAdminEmail);
  const pw = validatePassword(config.seedAdminPassword);
  if (!email || !pw.ok) {
    console.warn('[QuoteDesk] ADMIN_EMAIL/ADMIN_PASSWORD ignored because validation failed:', pw.error || 'invalid email');
    return;
  }
  const hash = await hashPassword(pw.value);
  const now = new Date().toISOString();
  await dbLayer.stmts.insertUser.run(
    crypto.randomUUID(),
    email,
    config.seedAdminName,
    hash,
    'owner',
    JSON.stringify(ALL_COMPANIES),
    now,
    now
  );
  console.log(`[QuoteDesk] Seeded initial owner account: ${email}`);
}

function createApp({ config, dbLayer }) {
  const guards = createAuthGuards({ config, dbLayer });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestIdMiddleware);
  app.use(createHelmetMiddleware(config));
  app.use(permissionsPolicyMiddleware);
  app.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  if (config.corsOrigins.size > 0) {
    app.use('/api', (req, res, next) => {
      const origin = String(req.headers.origin || '');
      if (origin && config.corsOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Authorization,Content-Type,X-CSRF-Token,If-Match,X-Request-Id'
        );
        res.setHeader('Access-Control-Expose-Headers', 'ETag,X-Request-Id,Retry-After');
      }
      if (req.method === 'OPTIONS') return res.status(204).end();
      return next();
    });
  }

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/') && (req.path.endsWith('/sync') || req.path.endsWith('/restore'))) return next();
    return express.json({ limit: '2mb', strict: true })(req, res, next);
  });

  const healthLimiter = createRateLimiter({ max: 180, windowMs: 60 * 1000 });

  app.get('/api/health', healthLimiter, async (_req, res, next) => {
    try {
      const userCount = Number((await dbLayer.stmts.countUsers.get())?.count || 0);
      return res.json({
        ok: true,
        service: 'QuoteDesk API',
        configured: guards.apiTokenConfigured || userCount > 0,
        authModes: {
          accounts: true,
          setupRequired: userCount === 0 && config.allowOpenSetup
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/ready', healthLimiter, async (_req, res) => {
    try {
      await dbLayer.stmts.ping.get();
      return res.json({ ok: true, db: dbLayer.engine || 'connected' });
    } catch {
      return res.status(503).json({ ok: false, db: 'unavailable' });
    }
  });

  app.use('/api/auth', createAuthRouter({ config, dbLayer, guards }));
  app.use('/api', createWorkspaceRouter({ dbLayer, guards }));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(
    express.static(config.publicDir, {
      dotfiles: 'deny',
      etag: true,
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        const base = path.basename(filePath);
        if (base === 'sw.js' || base === 'index.html' || base === 'manifest.json') {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (base === 'app.js' || base === 'styles.css') {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
      }
    })
  );

  app.get('*', (req, res) => {
    if (req.path.includes('..') || path.basename(req.path).startsWith('.')) {
      return res.status(404).end();
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(config.publicDir, 'index.html'));
  });

  app.use((err, req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Malformed JSON body', requestId: req.id });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Payload exceeds allowed size limit', requestId: req.id });
    }
    const status = Number(err?.statusCode || err?.status) || 500;
    if (status >= 400 && status < 500) {
      return res.status(status).json({ error: err.message || 'Bad request', requestId: req.id });
    }
    if (status === 503) {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: err.message || 'Service temporarily unavailable', requestId: req.id });
    }
    console.error(`[QuoteDesk][${req.id}] Unhandled error:`, err?.message || err);
    return res.status(500).json({ error: 'Internal server error', requestId: req.id });
  });

  return app;
}

async function start() {
  const config = loadConfig();
  const dbLayer = await initDatabase(config);
  await seedInitialAdminIfConfigured(config, dbLayer);
  await dbLayer.pruneMaintenance();

  const app = createApp({ config, dbLayer });
  const maintenanceTimer = setInterval(() => {
    dbLayer.pruneMaintenance();
  }, 60 * 60 * 1000);
  if (typeof maintenanceTimer.unref === 'function') maintenanceTimer.unref();

  const server = app.listen(config.port, config.host, () => {
    console.log(`QuoteDesk v3.0 (${dbLayer.engine}) running at http://localhost:${config.port} (${config.nodeEnv})`);
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 65000;

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(maintenanceTimer);
    console.log(`[QuoteDesk] Received ${signal}, shutting down cleanly...`);
    server.close(async () => {
      await dbLayer.close();
      process.exit(0);
    });
    setTimeout(async () => {
      await dbLayer.close();
      process.exit(1);
    }, 8000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return { app, config, dbLayer, server };
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[QuoteDesk] Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { createApp, start };
