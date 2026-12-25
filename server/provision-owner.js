'use strict';

/**
 * Controlled CLI provisioning script for creating the initial Super Owner account
 * while ALLOW_OPEN_SETUP=false in production.
 *
 * Usage:
 *   ADMIN_EMAIL=owner@company.com ADMIN_PASSWORD='StrongPassword#2026' node server/provision-owner.js
 * Or pass args securely via environment variables (recommended over shell args).
 */
const crypto = require('crypto');
const { loadConfig, ALL_COMPANIES } = require('./config');
const { initDatabase } = require('./db');
const { hashPassword } = require('./security');
const { validateEmail, validatePassword, cleanString } = require('./validators');

async function main() {
  const config = loadConfig();
  const dbLayer = await initDatabase(config);
  try {
    const email = validateEmail(process.env.ADMIN_EMAIL || process.argv[2]);
    const name = cleanString(process.env.ADMIN_NAME || process.argv[3] || 'Super Owner', 120);
    const pwRaw = process.env.ADMIN_PASSWORD || '';

    if (!email) {
      throw new Error('Provide a valid ADMIN_EMAIL environment variable.');
    }
    const pw = validatePassword(pwRaw);
    if (!pw.ok) {
      throw new Error(`Invalid ADMIN_PASSWORD: ${pw.error}`);
    }

    const existing = await dbLayer.stmts.getUserByEmail.get(email);
    const resetMode = ['true', '1'].includes(String(process.env.RESET_OWNER_PASSWORD || '').trim().toLowerCase());
    if (existing) {
      if (!resetMode) {
        console.log(`[QuoteDesk] User ${email} already exists (role: ${existing.role}). Set RESET_OWNER_PASSWORD=true to reset.`);
        return;
      }
      const newHash = await hashPassword(pw.value);
      const now = new Date().toISOString();
      await dbLayer.stmts.updateUserPassword.run(newHash, now, existing.id);
      await dbLayer.stmts.revokeAllUserSessions.run(now, existing.id);
      dbLayer.logAudit({
        company: 'system',
        action: 'auth.cli_reset_password',
        recordId: existing.id,
        actor: { id: 'cli', email: 'cli@local' },
        ip: 'local',
        requestId: 'cli-provision'
      });
      console.log(`[QuoteDesk] Password reset & all sessions revoked for ${email}`);
      return;
    }

    const passwordHash = await hashPassword(pw.value);
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await dbLayer.stmts.insertUser.run(
      id,
      email,
      name,
      passwordHash,
      'owner',
      JSON.stringify(ALL_COMPANIES),
      now,
      now
    );
    dbLayer.logAudit({
      company: 'system',
      action: 'auth.cli_provision_owner',
      recordId: id,
      actor: { id: 'cli', email: 'cli@local' },
      ip: 'local',
      requestId: 'cli-provision'
    });
    console.log(`[QuoteDesk] Super Owner account created: ${email} (id: ${id})`);
  } finally {
    await dbLayer.close();
  }
}

main().catch((err) => {
  console.error('[QuoteDesk] Provisioning failed:', err.message);
  process.exit(1);
});
