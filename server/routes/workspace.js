'use strict';

const express = require('express');
const crypto = require('crypto');
const { VALID_COMPANIES, VALID_KINDS } = require('../config');
const { createRateLimiter } = require('../security');
const { isSafeId, validateRecord, csvCell, cleanString } = require('../validators');

function formatRow(row) {
  let item;
  try {
    item = JSON.parse(row.data);
  } catch {
    return null;
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const logicalId = String(item.id || row.id);
  return {
    ...item,
    id: logicalId,
    company: row.company,
    version: Number(row.version) || 1,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {})
  };
}

/**
 * Builds the company-scoped workspace API router.
 * Compatible with both SQLite and Supabase PostgreSQL via async dbLayer.
 */
function createWorkspaceRouter({ dbLayer, guards }) {
  const router = express.Router();
  const { stmts, runTx, logAudit, allocateNext } = dbLayer;
  const { getClientIp, requireAuth, requireRole, requireCompanyAccess } = guards;

  const readLimiter = createRateLimiter({ max: 300, windowMs: 60 * 1000 });
  const writeLimiter = createRateLimiter({ max: 120, windowMs: 60 * 1000 });
  const syncLimiter = createRateLimiter({ max: 60, windowMs: 60 * 1000 });
  const exportLimiter = createRateLimiter({ max: 20, windowMs: 60 * 1000 });

  const syncBatchBodyParser = express.json({ limit: '8mb' });

  function validateKind(req, res) {
    const kind = String(req.params.kind || '');
    if (!VALID_KINDS.has(kind)) {
      res.status(400).json({ error: 'Invalid collection' });
      return null;
    }
    return kind;
  }

  async function findExistingRecord(stmtSet, company, kind, logicalId) {
    const namespaced = `${company}:${kind}:${logicalId}`;
    return (
      (await stmtSet.getRecordById.get(company, kind, namespaced)) ||
      (await stmtSet.getRecordById.get(company, kind, logicalId)) ||
      null
    );
  }

  router.get(
    '/audit/:company',
    readLimiter,
    requireAuth,
    requireRole('owner', 'admin'),
    async (req, res, next) => {
      try {
        const company = String(req.params.company || '');
        if (company === 'system') {
          if (req.user.role !== 'owner') {
            return res.status(403).json({ error: 'Only super owners can access system-wide audit logs.' });
          }
        } else {
          if (!VALID_COMPANIES.has(company)) {
            return res.status(400).json({ error: 'Invalid company' });
          }
          if (!req.user.companies.has(company)) {
            return res.status(403).json({ error: 'Access denied for this company workspace' });
          }
        }
        const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));
        const offset = Math.max(0, Math.min(50000, Number(req.query.offset) || 0));
        const action = cleanString(req.query.action || '', 64);

        const rows = action
          ? await stmts.listAuditByAction.all(company, action, limit, offset)
          : await stmts.listAudit.all(company, limit, offset);
        return res.json(rows);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.post(
    '/:company/next-number',
    writeLimiter,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner', 'admin', 'editor'),
    async (req, res, next) => {
      try {
        const { company } = req.params;
        const day = new Date()
          .toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
          .replaceAll('-', '');
        const seq = await allocateNext(company, day);
        const prefix = company === 'alliance' ? 'ALL' : 'GG';
        const id = `${prefix}-${day}-${String(seq).padStart(3, '0')}`;
        logAudit({
          company,
          action: 'quote.next_number',
          recordId: id,
          actor: req.user,
          ip: getClientIp(req),
          requestId: req.id
        });
        return res.json({ id, sequence: seq, day });
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get(
    '/:company/bootstrap',
    readLimiter,
    requireAuth,
    requireCompanyAccess,
    async (req, res, next) => {
      try {
        const { company } = req.params;
        const rows = await stmts.listActiveByCompany.all(company);
        const out = {
          company,
          serverTime: new Date().toISOString(),
          quotes: [],
          clients: [],
          products: [],
          settings: []
        };
        const seen = {
          quotes: new Set(),
          clients: new Set(),
          products: new Set(),
          settings: new Set()
        };
        for (const r of rows) {
          if (!VALID_KINDS.has(r.kind)) continue;
          const formatted = formatRow(r);
          if (!formatted) continue;
          if (seen[r.kind].has(formatted.id)) continue;
          seen[r.kind].add(formatted.id);
          out[r.kind].push(formatted);
        }
        return res.json(out);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.post(
    '/:company/sync',
    syncLimiter,
    syncBatchBodyParser,
    requireAuth,
    requireCompanyAccess,
    async (req, res, next) => {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const company = req.params.company;
        const changes = body.changes || {};
        const deletes = body.deletes || [];
        const since = typeof body.since === 'string' ? body.since : '';
        const actor = req.user;
        const ip = getClientIp(req);
        const requestId = req.id;

        const result = await runTx(async (txStmts) => {
          const now = new Date().toISOString();
          const applied = { quotes: [], clients: [], products: [], settings: [] };
          const deleted = [];
          const conflicts = [];
          const isReadOnly = actor.role === 'viewer';

          if (!isReadOnly) {
            for (const kind of VALID_KINDS) {
              const list = Array.isArray(changes?.[kind]) ? changes[kind] : [];
              if (list.length > 500) {
                throw Object.assign(new Error(`Sync batch for ${kind} exceeds limit of 500 records`), {
                  statusCode: 400
                });
              }
              if (kind === 'settings' && actor.role === 'editor' && list.length > 0) {
                conflicts.push({ kind: 'settings', id: 'company-settings', reason: 'forbidden_role' });
                continue;
              }
              for (const rawItem of list) {
                if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
                const logicalId = String(
                  rawItem.id || (kind === 'settings' ? 'company-settings' : crypto.randomUUID())
                ).trim();
                if (!isSafeId(logicalId)) {
                  conflicts.push({ kind, id: logicalId.slice(0, 40), reason: 'invalid_id' });
                  continue;
                }

                const baseVersion = rawItem.baseVersion !== undefined ? Number(rawItem.baseVersion) : undefined;
                const forceOverwrite = rawItem.force === true;
                const existing = await findExistingRecord(txStmts, company, kind, logicalId);

                if (
                  existing &&
                  !forceOverwrite &&
                  Number.isFinite(baseVersion) &&
                  baseVersion < Number(existing.version)
                ) {
                  conflicts.push({
                    kind,
                    id: logicalId,
                    reason: 'version_conflict',
                    serverVersion: Number(existing.version),
                    deleted: Boolean(existing.deleted_at),
                    serverRecord: formatRow(existing)
                  });
                  continue;
                }

                let cleaned;
                try {
                  cleaned = validateRecord(kind, rawItem, company, logicalId);
                } catch (err) {
                  conflicts.push({ kind, id: logicalId, reason: 'validation_error', message: err.message });
                  continue;
                }

                const nextVersion = existing ? Number(existing.version) + 1 : 1;
                const storageId = existing ? existing.id : `${company}:${kind}:${logicalId}`;
                const serialized = JSON.stringify(cleaned);
                if (existing) {
                  await txStmts.updateRecord.run(serialized, now, nextVersion, actor.id, storageId, company, kind);
                } else {
                  await txStmts.insertRecord.run(storageId, company, kind, serialized, now, nextVersion, actor.id);
                }
                applied[kind].push({ id: logicalId, version: nextVersion, updatedAt: now });
              }
            }

            const deleteList = Array.isArray(deletes) ? deletes : [];
            if (deleteList.length > 500) {
              throw Object.assign(new Error('Sync delete batch exceeds limit of 500 records'), { statusCode: 400 });
            }
            for (const del of deleteList) {
              const kind = String(del?.kind || '');
              const logicalId = String(del?.id || '');
              if (!VALID_KINDS.has(kind) || kind === 'settings' || !isSafeId(logicalId)) continue;
              const existing = await findExistingRecord(txStmts, company, kind, logicalId);
              if (!existing || existing.deleted_at) continue;
              const nextVersion = Number(existing.version) + 1;
              await txStmts.softDeleteRecord.run(
                now,
                now,
                nextVersion,
                actor.id,
                company,
                kind,
                `${company}:${kind}:${logicalId}`,
                logicalId
              );
              deleted.push({ kind, id: logicalId, version: nextVersion, deletedAt: now });
            }

            const totalUpserts =
              applied.quotes.length + applied.clients.length + applied.products.length + applied.settings.length;
            if (totalUpserts > 0 || deleted.length > 0) {
              logAudit({
                company,
                action: 'workspace.sync',
                recordId: `upserts:${totalUpserts},deletes:${deleted.length}`,
                actor,
                ip,
                requestId
              });
            }
          }

          const validSince = since && !Number.isNaN(Date.parse(since)) ? since : '';
          const records = {};
          for (const kind of VALID_KINDS) {
            const rows = validSince
              ? await txStmts.listRecordsSince.all(company, kind, validSince)
              : await txStmts.listAllRecords.all(company, kind);
            const seen = new Set();
            const items = [];
            for (const r of rows) {
              const formatted = formatRow(r);
              if (!formatted) continue;
              if (seen.has(formatted.id)) continue;
              seen.add(formatted.id);
              items.push(formatted);
            }
            records[kind] = items;
          }

          return {
            ok: true,
            company,
            serverTime: now,
            readOnly: isReadOnly,
            applied,
            deleted,
            conflicts,
            records
          };
        });

        return res.json(result);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get(
    '/:company/quotes/export.csv',
    exportLimiter,
    requireAuth,
    requireCompanyAccess,
    async (req, res, next) => {
      try {
        const { company } = req.params;
        const rows = await stmts.listActiveRecords.all(company, 'quotes');
        const cols = [
          'id',
          'clientCompany',
          'clientState',
          'subject',
          'created',
          'due',
          'status',
          'subtotal',
          'overallDiscountAmount',
          'tax',
          'extra',
          'roundoff',
          'total'
        ];
        const lines = [cols.join(',')];
        const seen = new Set();
        for (const r of rows) {
          const q = formatRow(r);
          if (!q || seen.has(q.id)) continue;
          seen.add(q.id);
          lines.push(
            cols
              .map((k) => csvCell(k === 'clientCompany' ? q.clientCompany || q.clientName : q[k]))
              .join(',')
          );
        }
        logAudit({
          company,
          action: 'quotes.export_csv',
          recordId: `rows:${seen.size}`,
          actor: req.user,
          ip: getClientIp(req),
          requestId: req.id
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="quotedesk-${company}-quotations.csv"`
        );
        return res.send(lines.join('\n'));
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get(
    '/:company/backup',
    exportLimiter,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner', 'admin'),
    async (req, res, next) => {
      try {
        const { company } = req.params;
        const rows = await stmts.listActiveByCompany.all(company);
        const payload = {
          format: 'quotedesk-company-backup',
          version: 3,
          exportedAt: new Date().toISOString(),
          company,
          quotes: [],
          clients: [],
          products: [],
          settings: []
        };
        for (const r of rows) {
          const formatted = formatRow(r);
          if (formatted && VALID_KINDS.has(r.kind)) payload[r.kind].push(formatted);
        }
        logAudit({
          company,
          action: 'workspace.backup',
          recordId: company,
          actor: req.user,
          ip: getClientIp(req),
          requestId: req.id
        });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="quotedesk-${company}-backup.json"`
        );
        return res.send(JSON.stringify(payload, null, 2));
      } catch (err) {
        return next(err);
      }
    }
  );

  router.post(
    '/:company/restore',
    syncLimiter,
    syncBatchBodyParser,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner'),
    async (req, res, next) => {
      try {
        const company = req.params.company;
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return res.status(400).json({ error: 'Backup payload must be a JSON object' });
        }
        const counts = await runTx(async (txStmts) => {
          const now = new Date().toISOString();
          await txStmts.deleteAllCompanyRecords.run(company);
          const out = { quotes: 0, clients: 0, products: 0, settings: 0 };
          for (const kind of VALID_KINDS) {
            const arr = Array.isArray(body[kind]) ? body[kind] : [];
            if (arr.length > 5000) {
              throw Object.assign(new Error(`Too many ${kind} records in backup`), { statusCode: 400 });
            }
            const seen = new Set();
            for (const raw of arr) {
              const logicalId = String(
                raw?.id || (kind === 'settings' ? 'company-settings' : crypto.randomUUID())
              ).trim();
              if (!isSafeId(logicalId) || seen.has(logicalId)) continue;
              seen.add(logicalId);
              const cleaned = validateRecord(kind, raw, company, logicalId);
              await txStmts.insertRecord.run(
                `${company}:${kind}:${logicalId}`,
                company,
                kind,
                JSON.stringify(cleaned),
                now,
                1,
                req.user.id
              );
              out[kind] += 1;
            }
          }
          logAudit({
            company,
            action: 'workspace.restore',
            recordId: JSON.stringify(out),
            actor: req.user,
            ip: getClientIp(req),
            requestId: req.id
          });
          return out;
        });
        return res.json({ ok: true, restored: counts });
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get(
    '/:company/:kind',
    readLimiter,
    requireAuth,
    requireCompanyAccess,
    async (req, res, next) => {
      try {
        const kind = validateKind(req, res);
        if (!kind) return undefined;
        const { company } = req.params;
        const includeDeleted = req.query.includeDeleted === '1';
        const since =
          typeof req.query.since === 'string' && !Number.isNaN(Date.parse(req.query.since))
            ? req.query.since
            : '';

        const rows = since
          ? await stmts.listRecordsSince.all(company, kind, since)
          : includeDeleted
          ? await stmts.listAllRecords.all(company, kind)
          : await stmts.listActiveRecords.all(company, kind);

        const seen = new Set();
        const out = [];
        for (const r of rows) {
          const formatted = formatRow(r);
          if (!formatted) continue;
          if (seen.has(formatted.id)) continue;
          seen.add(formatted.id);
          out.push(formatted);
        }
        return res.json(out);
      } catch (err) {
        return next(err);
      }
    }
  );

  router.get(
    '/:company/:kind/:id',
    readLimiter,
    requireAuth,
    requireCompanyAccess,
    async (req, res, next) => {
      try {
        const kind = validateKind(req, res);
        if (!kind) return undefined;
        const id = String(req.params.id || '');
        if (!isSafeId(id)) return res.status(400).json({ error: 'Invalid record id format' });
        const row = await findExistingRecord(stmts, req.params.company, kind, id);
        if (!row || row.deleted_at) return res.status(404).json({ error: 'Record not found' });
        const formatted = formatRow(row);
        if (!formatted) return res.status(404).json({ error: 'Record not found' });
        return res.json(formatted);
      } catch (err) {
        return next(err);
      }
    }
  );

  async function handleUpsert(req, res, forcedId, next) {
    try {
      const kind = validateKind(req, res);
      if (!kind) return undefined;
      const { company } = req.params;

      if (kind === 'settings' && req.user.role === 'editor') {
        return res.status(403).json({ error: 'Only owners or admins can update company settings.' });
      }

      const raw = req.body;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return res.status(400).json({ error: 'Record must be a JSON object' });
      }
      const logicalId = String(
        forcedId || raw.id || (kind === 'settings' ? 'company-settings' : crypto.randomUUID())
      ).trim();
      if (!isSafeId(logicalId)) {
        return res.status(400).json({ error: 'Invalid record id format' });
      }

      const existing = await findExistingRecord(stmts, company, kind, logicalId);
      const ifMatchHeader = req.headers['if-match'];
      const expectedVersion =
        ifMatchHeader !== undefined
          ? Number(String(ifMatchHeader).replace(/^W\/|"|"$/g, ''))
          : raw.baseVersion !== undefined
          ? Number(raw.baseVersion)
          : undefined;

      if (existing && Number.isFinite(expectedVersion) && expectedVersion !== Number(existing.version)) {
        return res.status(409).json({
          error: 'Record was modified on another device. Refresh and retry.',
          serverVersion: Number(existing.version),
          record: formatRow(existing)
        });
      }

      const cleaned = validateRecord(kind, raw, company, logicalId);
      const now = new Date().toISOString();
      const nextVersion = existing ? Number(existing.version) + 1 : 1;
      const storageId = existing ? existing.id : `${company}:${kind}:${logicalId}`;

      if (existing) {
        await stmts.updateRecord.run(JSON.stringify(cleaned), now, nextVersion, req.user.id, storageId, company, kind);
      } else {
        await stmts.insertRecord.run(storageId, company, kind, JSON.stringify(cleaned), now, nextVersion, req.user.id);
      }

      logAudit({
        company,
        action: `${kind}.save`,
        recordId: logicalId,
        actor: req.user,
        ip: getClientIp(req),
        requestId: req.id
      });
      res.setHeader('ETag', `"${nextVersion}"`);
      return res.json({
        ok: true,
        id: logicalId,
        version: nextVersion,
        updatedAt: now,
        record: { ...cleaned, version: nextVersion, updatedAt: now }
      });
    } catch (err) {
      return next(err);
    }
  }

  router.post(
    '/:company/:kind',
    writeLimiter,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner', 'admin', 'editor'),
    (req, res, next) => handleUpsert(req, res, null, next)
  );

  router.put(
    '/:company/:kind/:id',
    writeLimiter,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner', 'admin', 'editor'),
    (req, res, next) => handleUpsert(req, res, req.params.id, next)
  );

  router.delete(
    '/:company/:kind/:id',
    writeLimiter,
    requireAuth,
    requireCompanyAccess,
    requireRole('owner', 'admin', 'editor'),
    async (req, res, next) => {
      try {
        const kind = validateKind(req, res);
        if (!kind) return undefined;
        if (kind === 'settings') {
          return res.status(400).json({ error: 'Company settings cannot be deleted.' });
        }
        const { company, id } = req.params;
        if (!isSafeId(String(id || ''))) {
          return res.status(400).json({ error: 'Invalid record id format' });
        }
        const existing = await findExistingRecord(stmts, company, kind, id);
        if (!existing || existing.deleted_at) {
          return res.json({ ok: true, deleted: 0 });
        }
        const now = new Date().toISOString();
        const nextVersion = Number(existing.version) + 1;
        const result = await stmts.softDeleteRecord.run(
          now,
          now,
          nextVersion,
          req.user.id,
          company,
          kind,
          `${company}:${kind}:${id}`,
          id
        );
        logAudit({
          company,
          action: `${kind}.delete`,
          recordId: id,
          actor: req.user,
          ip: getClientIp(req),
          requestId: req.id
        });
        return res.json({ ok: true, deleted: result.changes, version: nextVersion, deletedAt: now });
      } catch (err) {
        return next(err);
      }
    }
  );

  return router;
}

module.exports = { createWorkspaceRouter };
