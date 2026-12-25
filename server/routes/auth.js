'use strict';

const express = require('express');
const crypto = require('crypto');
const { ALL_COMPANIES } = require('../config');
const {
  hashPassword,
  verifyPassword,
  sha256Hex,
  signAccessJwt,
  verifyAccessJwt,
  generateOpaqueToken,
  parseCookies,
  setAuthCookies,
  clearAuthCookies,
  createRateLimiter,
  createLockoutTracker,
  publicUser
} = require('../security');
const {
  cleanString,
  validateEmail,
  validatePassword,
  validateRoleAndCompanies,
  isSafeId
} = require('../validators');

/**
 * Builds the authentication & RBAC user-management router.
 * Compatible with both SQLite and Supabase PostgreSQL via async dbLayer.
 */
function createAuthRouter({ config, dbLayer, guards }) {
  const router = express.Router();
  const { stmts, runTx, logAudit } = dbLayer;
  const { getClientIp, requireAuth, requireRole, isAllowedOrigin, verifyCsrf } = guards;

  const loginLimiter = createRateLimiter({ max: 20, windowMs: 15 * 60 * 1000 });
  const refreshLimiter = createRateLimiter({ max: 60, windowMs: 15 * 60 * 1000 });
  const adminLimiter = createRateLimiter({ max: 60, windowMs: 60 * 1000 });
  const loginLockout = createLockoutTracker({ maxFailures: 10, windowMs: 15 * 60 * 1000 });

  async function issueSession(req, res, userRow, familyId = crypto.randomUUID()) {
    const access = signAccessJwt(userRow, dbLayer.jwtSecret, config.accessTokenTtlSec);
    const refreshRaw = generateOpaqueToken(32);
    const refreshHash = sha256Hex(refreshRaw);
    const csrfToken = generateOpaqueToken(24);
    const nowIso = new Date().toISOString();
    const refreshExpiresAt = new Date(Date.now() + config.refreshTokenTtlSec * 1000).toISOString();

    await stmts.insertSession.run(
      refreshHash,
      userRow.id,
      familyId,
      nowIso,
      refreshExpiresAt,
      cleanString(req.headers['user-agent'] || '', 256),
      getClientIp(req)
    );

    setAuthCookies(res, req, config, {
      accessToken: access.token,
      refreshToken: refreshRaw,
      csrfToken
    });

    return {
      user: publicUser(userRow),
      expiresAt: access.expiresAt
    };
  }

  router.get('/status', async (_req, res, next) => {
    try {
      const userCount = Number((await stmts.countUsers.get())?.count || 0);
      return res.json({
        setupRequired: userCount === 0 && config.allowOpenSetup,
        hasUsers: userCount > 0
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/setup', loginLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOrigin(req)) {
        return res.status(403).json({ error: 'Cross-origin setup request rejected' });
      }
      if (!config.allowOpenSetup) {
        return res.status(403).json({ error: 'Open first-run setup is disabled on this server' });
      }
      const existingCount = Number((await stmts.countUsers.get())?.count || 0);
      if (existingCount > 0) {
        return res.status(403).json({ error: 'Workspace setup is already completed. Please sign in.' });
      }
      const email = validateEmail(req.body?.email);
      if (!email) return res.status(400).json({ error: 'Enter a valid email address.' });
      const name = cleanString(req.body?.name, 120) || 'Workspace Owner';
      const pwCheck = validatePassword(req.body?.password);
      if (!pwCheck.ok) return res.status(400).json({ error: pwCheck.error });

      const passwordHash = await hashPassword(pwCheck.value);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();

      let created;
      try {
        created = await runTx(async (txStmts) => {
          const count = Number((await txStmts.countUsers.get())?.count || 0);
          if (count > 0) return false;
          await txStmts.insertUser.run(
            id,
            email,
            name,
            passwordHash,
            'owner',
            JSON.stringify(ALL_COMPANIES),
            now,
            now
          );
          return true;
        });
      } catch (err) {
        if (String(err?.code || '').includes('SQLITE_CONSTRAINT') || String(err?.code || '') === '23505') {
          return res.status(409).json({ error: 'Account already exists.' });
        }
        throw err;
      }

      if (!created) {
        return res.status(403).json({ error: 'Workspace setup is already completed. Please sign in.' });
      }

      const userRow = await stmts.getUserById.get(id);
      logAudit({
        company: 'system',
        action: 'auth.setup_owner',
        recordId: id,
        actor: userRow,
        ip: getClientIp(req),
        requestId: req.id
      });
      const session = await issueSession(req, res, userRow);
      return res.status(201).json(session);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOrigin(req)) {
        return res.status(403).json({ error: 'Cross-origin login request rejected' });
      }
      const ip = getClientIp(req);
      const email = validateEmail(req.body?.email);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
      }

      const ipWait = loginLockout.getRetryAfter(`ip:${ip}`);
      const emailWait = loginLockout.getRetryAfter(`email:${email}`);
      const waitSec = Math.max(ipWait, emailWait);
      if (waitSec > 0) {
        res.setHeader('Retry-After', String(waitSec));
        return res.status(429).json({
          error: 'Too many failed sign-in attempts. Please retry later.',
          retryAfterSec: waitSec
        });
      }

      const userRow = await stmts.getUserByEmail.get(email);
      const ok = await verifyPassword(password, userRow ? userRow.password_hash : null);
      if (!userRow || !ok || !userRow.active) {
        loginLockout.recordFailure(`ip:${ip}`);
        loginLockout.recordFailure(`email:${email}`);
        logAudit({
          company: 'system',
          action: 'auth.login_failed',
          recordId: email,
          actor: null,
          ip,
          requestId: req.id
        });
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      loginLockout.clear(`ip:${ip}`);
      loginLockout.clear(`email:${email}`);
      const now = new Date().toISOString();
      await stmts.updateUserLogin.run(now, now, userRow.id);
      const updatedUser = await stmts.getUserById.get(userRow.id);

      logAudit({
        company: 'system',
        action: 'auth.login',
        recordId: userRow.id,
        actor: updatedUser,
        ip,
        requestId: req.id
      });

      const session = await issueSession(req, res, updatedUser);
      return res.json(session);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/refresh', refreshLimiter, async (req, res, next) => {
    try {
      if (!isAllowedOrigin(req)) {
        return res.status(403).json({ error: 'Cross-origin refresh rejected' });
      }
      const cookies = parseCookies(req.headers.cookie);
      const rawRefresh = String(cookies.qd_refresh || req.body?.refreshToken || '');
      const viaCookie = Boolean(cookies.qd_refresh);
      if (viaCookie && !verifyCsrf(req, res)) {
        return undefined;
      }
      if (!rawRefresh || rawRefresh.length < 20) {
        clearAuthCookies(res, req, config);
        return res.status(401).json({ error: 'Refresh token required' });
      }

      const oldHash = sha256Hex(rawRefresh);
      const existing = await stmts.getSession.get(oldHash);
      if (!existing) {
        clearAuthCookies(res, req, config);
        return res.status(401).json({ error: 'Invalid refresh token' });
      }

      const newRefreshRaw = generateOpaqueToken(32);
      const newRefreshHash = sha256Hex(newRefreshRaw);
      const nowIso = new Date().toISOString();
      const newExpiresAt = new Date(Date.now() + config.refreshTokenTtlSec * 1000).toISOString();
      const ua = cleanString(req.headers['user-agent'] || '', 256);
      const ip = getClientIp(req);

      const result = await runTx(async (txStmts) => {
        const row = await txStmts.getSession.get(oldHash);
        if (!row) return { status: 'missing' };
        if (row.revoked_at) {
          await txStmts.revokeSessionFamily.run(nowIso, row.family_id);
          return { status: 'reused', familyId: row.family_id, userId: row.user_id };
        }
        if (new Date(row.expires_at).getTime() <= Date.now()) {
          await txStmts.revokeSession.run(nowIso, oldHash);
          return { status: 'expired' };
        }
        const upd = await txStmts.markSessionRotated.run(newRefreshHash, nowIso, oldHash);
        if (upd.changes !== 1) {
          await txStmts.revokeSessionFamily.run(nowIso, row.family_id);
          return { status: 'reused', familyId: row.family_id, userId: row.user_id };
        }
        await txStmts.insertSession.run(
          newRefreshHash,
          existing.user_id,
          existing.family_id,
          nowIso,
          newExpiresAt,
          ua,
          ip
        );
        return { status: 'ok', familyId: row.family_id, userId: row.user_id };
      });

      if (result.status !== 'ok') {
        if (result.status === 'reused') {
          logAudit({
            company: 'system',
            action: 'security.refresh_reuse_detected',
            recordId: result.familyId,
            actor: { id: result.userId, email: null },
            ip,
            requestId: req.id
          });
        }
        clearAuthCookies(res, req, config);
        return res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      }

      const userRow = await stmts.getUserById.get(result.userId);
      if (!userRow || !userRow.active) {
        await stmts.revokeSessionFamily.run(nowIso, result.familyId);
        clearAuthCookies(res, req, config);
        return res.status(401).json({ error: 'Account inactive' });
      }

      const access = signAccessJwt(userRow, dbLayer.jwtSecret, config.accessTokenTtlSec);
      const csrfToken = cookies.qd_csrf || generateOpaqueToken(24);
      setAuthCookies(res, req, config, {
        accessToken: access.token,
        refreshToken: newRefreshRaw,
        csrfToken
      });

      return res.json({
        user: publicUser(userRow),
        expiresAt: access.expiresAt
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      if (!isAllowedOrigin(req)) {
        return res.status(403).json({ error: 'Cross-origin logout rejected' });
      }
      const cookies = parseCookies(req.headers.cookie);
      const nowIso = new Date().toISOString();
      if (cookies.qd_refresh) {
        await stmts.revokeSession.run(nowIso, sha256Hex(cookies.qd_refresh));
      }
      const rawAccess =
        String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() ||
        cookies.qd_access ||
        '';
      if (rawAccess) {
        const payload = verifyAccessJwt(rawAccess, dbLayer.jwtSecret);
        if (payload?.jti && payload?.exp) {
          await stmts.revokeJti.run(payload.jti, new Date(payload.exp * 1000).toISOString());
        }
      }
      clearAuthCookies(res, req, config);
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout-all', requireAuth, async (req, res, next) => {
    try {
      if (req.user.authType === 'api-token') {
        return res.status(400).json({ error: 'Cannot logout-all for static API token' });
      }
      const nowIso = new Date().toISOString();
      await stmts.revokeAllUserSessions.run(nowIso, req.user.id);
      await stmts.bumpTokenVersion.run(nowIso, req.user.id);
      clearAuthCookies(res, req, config);
      logAudit({
        company: 'system',
        action: 'auth.logout_all',
        recordId: req.user.id,
        actor: req.user,
        ip: getClientIp(req),
        requestId: req.id
      });
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      if (req.user.authType === 'api-token') {
        return res.json({
          user: {
            id: 'api-token',
            email: 'api-token@system',
            name: 'API Sync Token',
            role: 'owner',
            companies: [...ALL_COMPANIES],
            active: true
          },
          authType: 'api-token'
        });
      }
      const userRow = await stmts.getUserById.get(req.user.id);
      return res.json({
        user: publicUser(userRow),
        authType: req.user.authType
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/change-password', loginLimiter, requireAuth, async (req, res, next) => {
    try {
      if (req.user.authType === 'api-token') {
        return res.status(400).json({ error: 'Password change is unavailable for static API token.' });
      }
      const currentPw = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const pwCheck = validatePassword(req.body?.newPassword);
      if (!currentPw) return res.status(400).json({ error: 'Current password is required.' });
      if (!pwCheck.ok) return res.status(400).json({ error: pwCheck.error });

      const userRow = await stmts.getUserById.get(req.user.id);
      const ok = await verifyPassword(currentPw, userRow.password_hash);
      if (!ok) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }
      if (currentPw === pwCheck.value) {
        return res.status(400).json({ error: 'New password must differ from current password.' });
      }

      const newHash = await hashPassword(pwCheck.value);
      const nowIso = new Date().toISOString();
      await stmts.updateUserPassword.run(newHash, nowIso, req.user.id);
      await stmts.revokeAllUserSessions.run(nowIso, req.user.id);

      const updatedUser = await stmts.getUserById.get(req.user.id);
      logAudit({
        company: 'system',
        action: 'auth.password_changed',
        recordId: req.user.id,
        actor: updatedUser,
        ip: getClientIp(req),
        requestId: req.id
      });
      const session = await issueSession(req, res, updatedUser);
      return res.json(session);
    } catch (err) {
      return next(err);
    }
  });

  function canAdminManageTarget(actor, targetRow) {
    if (actor.role === 'owner') return true;
    if (actor.role !== 'admin') return false;
    if (targetRow.role === 'owner' || targetRow.role === 'admin') return false;
    let targetCompanies;
    try {
      targetCompanies = JSON.parse(targetRow.companies || '[]');
    } catch {
      return false;
    }
    if (!Array.isArray(targetCompanies) || targetCompanies.length === 0) return false;
    return targetCompanies.every((c) => actor.companies.has(String(c)));
  }

  function areCompaniesWithinActorScope(actor, companies) {
    if (actor.role === 'owner') return true;
    return Array.isArray(companies) && companies.length > 0 && companies.every((c) => actor.companies.has(String(c)));
  }

  router.get('/users', adminLimiter, requireAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const rows = await stmts.listUsers.all();
      const visible =
        req.user.role === 'owner'
          ? rows
          : rows.filter((row) => canAdminManageTarget(req.user, row));
      return res.json(visible.map(publicUser));
    } catch (err) {
      return next(err);
    }
  });

  router.post('/users', adminLimiter, requireAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const email = validateEmail(req.body?.email);
      if (!email) return res.status(400).json({ error: 'Enter a valid email address.' });
      const name = cleanString(req.body?.name, 120);
      if (!name) return res.status(400).json({ error: 'Name is required.' });
      const pwCheck = validatePassword(req.body?.password);
      if (!pwCheck.ok) return res.status(400).json({ error: pwCheck.error });
      const rc = validateRoleAndCompanies(req.body?.role, req.body?.companies);
      if (!rc.ok) return res.status(400).json({ error: rc.error });
      if ((rc.role === 'owner' || rc.role === 'admin') && req.user.role !== 'owner') {
        return res.status(403).json({ error: 'Only a super owner can create owner or admin accounts.' });
      }
      if (!areCompaniesWithinActorScope(req.user, rc.companies)) {
        return res.status(403).json({ error: 'Cannot assign users to a company outside your scope.' });
      }
      if (await stmts.getUserByEmail.get(email)) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const hash = await hashPassword(pwCheck.value);
      await stmts.insertUser.run(id, email, name, hash, rc.role, JSON.stringify(rc.companies), now, now);

      const created = await stmts.getUserById.get(id);
      logAudit({
        company: rc.companies.length === 1 ? rc.companies[0] : 'system',
        action: 'user.create',
        recordId: id,
        actor: req.user,
        ip: getClientIp(req),
        requestId: req.id
      });
      return res.status(201).json(publicUser(created));
    } catch (err) {
      return next(err);
    }
  });

  router.patch('/users/:id', adminLimiter, requireAuth, requireRole('owner', 'admin'), async (req, res, next) => {
    try {
      const targetId = String(req.params.id || '');
      if (!isSafeId(targetId)) return res.status(400).json({ error: 'Invalid user ID' });
      const target = await stmts.getUserById.get(targetId);
      if (!target) return res.status(404).json({ error: 'User not found' });

      if (!canAdminManageTarget(req.user, target)) {
        return res.status(403).json({ error: 'Insufficient permissions to manage this user account.' });
      }

      const name = req.body?.name !== undefined ? cleanString(req.body.name, 120) : target.name;
      if (!name) return res.status(400).json({ error: 'Name cannot be empty.' });

      const nextRole = req.body?.role !== undefined ? req.body.role : target.role;
      let currentCompanies;
      try {
        currentCompanies = JSON.parse(target.companies || '[]');
      } catch {
        currentCompanies = [];
      }
      const nextCompanies = req.body?.companies !== undefined ? req.body.companies : currentCompanies;
      const rc = validateRoleAndCompanies(nextRole, nextCompanies);
      if (!rc.ok) return res.status(400).json({ error: rc.error });
      if ((rc.role === 'owner' || rc.role === 'admin') && req.user.role !== 'owner') {
        return res.status(403).json({ error: 'Only a super owner can assign owner or admin roles.' });
      }
      if (!areCompaniesWithinActorScope(req.user, rc.companies)) {
        return res.status(403).json({ error: 'Cannot assign users to a company outside your scope.' });
      }

      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : target.active;
      if (target.role === 'owner' && target.active === 1 && (rc.role !== 'owner' || active === 0)) {
        const ownerCount = Number((await stmts.countActiveOwners.get())?.count || 0);
        if (ownerCount <= 1) {
          return res.status(400).json({ error: 'Cannot demote or deactivate the last active owner.' });
        }
      }

      const now = new Date().toISOString();
      await stmts.updateUserAccess.run(name, rc.role, JSON.stringify(rc.companies), active, now, targetId);
      if (!active) {
        await stmts.revokeAllUserSessions.run(now, targetId);
      }

      const updated = await stmts.getUserById.get(targetId);
      logAudit({
        company: rc.companies.length === 1 ? rc.companies[0] : 'system',
        action: 'user.update',
        recordId: targetId,
        actor: req.user,
        ip: getClientIp(req),
        requestId: req.id
      });
      return res.json(publicUser(updated));
    } catch (err) {
      return next(err);
    }
  });

  router.post(
    '/users/:id/reset-password',
    adminLimiter,
    requireAuth,
    requireRole('owner', 'admin'),
    async (req, res, next) => {
      try {
        const targetId = String(req.params.id || '');
        if (!isSafeId(targetId)) return res.status(400).json({ error: 'Invalid user ID' });
        const target = await stmts.getUserById.get(targetId);
        if (!target) return res.status(404).json({ error: 'User not found' });
        if (!canAdminManageTarget(req.user, target)) {
          return res.status(403).json({ error: 'Insufficient permissions to reset this user password.' });
        }
        const pwCheck = validatePassword(req.body?.newPassword);
        if (!pwCheck.ok) return res.status(400).json({ error: pwCheck.error });

        const hash = await hashPassword(pwCheck.value);
        const now = new Date().toISOString();
        await stmts.updateUserPassword.run(hash, now, targetId);
        await stmts.revokeAllUserSessions.run(now, targetId);
        let targetCos = [];
        try {
          targetCos = JSON.parse(target.companies || '[]');
        } catch {
          targetCos = [];
        }
        logAudit({
          company: targetCos.length === 1 ? targetCos[0] : 'system',
          action: 'user.password_reset',
          recordId: targetId,
          actor: req.user,
          ip: getClientIp(req),
          requestId: req.id
        });
        return res.json({ ok: true });
      } catch (err) {
        return next(err);
      }
    }
  );

  return router;
}

module.exports = { createAuthRouter };
