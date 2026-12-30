import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { ActionGuardError } from './errors.mjs';

const require = createRequire(import.meta.url);

export function isSqliteAvailable() {
  try {
    const mod = require('node:sqlite');
    return typeof mod?.DatabaseSync === 'function';
  } catch {
    return false;
  }
}

function loadDatabaseSync() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    if (typeof DatabaseSync === 'function') return DatabaseSync;
  } catch {
    // Handled below with actionable message.
  }
  throw new ActionGuardError(
    'VALIDATION_ERROR',
    `createSqliteStore requires Node.js >=22.13.0 for built-in node:sqlite (current: ${process.version}). Use createJsonlStore() or createMemoryStore() on Node 20.`,
  );
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function duplicateKeyError(key) {
  return new ActionGuardError(
    'IDEMPOTENCY_CONFLICT',
    `Idempotency key "${key}" is already running.`,
    { idempotencyKey: key },
  );
}

function chooseLatest(rows) {
  return [...rows].sort((a, b) => {
    const statusRank = { succeeded: 0, running: 1 };
    const rankDiff = (statusRank[a.status] ?? 2) - (statusRank[b.status] ?? 2);
    return rankDiff || String(b.createdAt).localeCompare(String(a.createdAt));
  })[0] ?? null;
}

function keyLockPath(target, key) {
  const digest = createHash('sha256').update(String(key)).digest('hex');
  return `${target}.locks/${digest}`;
}

export function createMemoryStore() {
  const byId = new Map();
  const byKey = new Map();

  return {
    getById(receiptId) {
      return clone(byId.get(receiptId) ?? null);
    },
    getByIdempotencyKey(key) {
      if (!key) return null;
      return clone(chooseLatest(byKey.get(key) ?? []));
    },
    begin(record) {
      const saved = clone(record);
      if (saved.idempotencyKey) {
        const rows = byKey.get(saved.idempotencyKey) ?? [];
        if (rows.some((row) => row.status === 'running')) throw duplicateKeyError(saved.idempotencyKey);
        rows.push(saved);
        byKey.set(saved.idempotencyKey, rows);
      }
      byId.set(saved.receiptId, saved);
      return clone(saved);
    },
    complete(receiptId, patch) {
      const current = byId.get(receiptId);
      if (!current) return null;
      const updated = { ...current, ...clone(patch) };
      byId.set(receiptId, updated);
      if (updated.idempotencyKey) {
        const rows = byKey.get(updated.idempotencyKey) ?? [];
        const index = rows.findIndex((row) => row.receiptId === receiptId);
        if (index >= 0) rows[index] = updated;
        else rows.push(updated);
        byKey.set(updated.idempotencyKey, rows);
      }
      return clone(updated);
    },
    list({ tool = null, status = null, limit = 100 } = {}) {
      let rows = [...byId.values()].reverse();
      if (tool) rows = rows.filter((r) => r.tool === tool);
      if (status) rows = rows.filter((r) => r.status === status);
      return rows.slice(0, limit).map(clone);
    },
    close() {},
  };
}

export function createJsonlStore(filePath) {
  const target = resolve(filePath);
  const byId = new Map();
  const byKey = new Map();
  const activeLocks = new Map();

  if (existsSync(target)) {
    const content = readFileSync(target, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed);
      if (event.type === 'begin') {
        byId.set(event.record.receiptId, event.record);
        if (event.record.idempotencyKey) {
          const rows = byKey.get(event.record.idempotencyKey) ?? [];
          rows.push(event.record);
          byKey.set(event.record.idempotencyKey, rows);
        }
      } else if (event.type === 'update') {
        const current = byId.get(event.receiptId);
        if (current) {
          const updated = { ...current, ...event.patch };
          byId.set(event.receiptId, updated);
          if (updated.idempotencyKey) {
            const rows = byKey.get(updated.idempotencyKey) ?? [];
            const index = rows.findIndex((row) => row.receiptId === event.receiptId);
            if (index >= 0) rows[index] = updated;
            else rows.push(updated);
            byKey.set(updated.idempotencyKey, rows);
          }
        }
      }
    }
  }

  function append(event) {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, JSON.stringify(event) + '\n', 'utf8');
  }

  function reserveKey(key, receiptId) {
    if (!key) return;
    const lockPath = keyLockPath(target, key);
    mkdirSync(dirname(lockPath), { recursive: true });
    try {
      appendFileSync(lockPath, receiptId, { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw duplicateKeyError(key);
      throw error;
    }
    activeLocks.set(receiptId, lockPath);
  }

  function releaseKey(receiptId) {
    const lockPath = activeLocks.get(receiptId);
    if (!lockPath) return;
    rmSync(lockPath, { force: true });
    activeLocks.delete(receiptId);
  }

  return {
    getById(receiptId) {
      return clone(byId.get(receiptId) ?? null);
    },
    getByIdempotencyKey(key) {
      if (!key) return null;
      return clone(chooseLatest(byKey.get(key) ?? []));
    },
    begin(record) {
      const saved = clone(record);
      reserveKey(saved.idempotencyKey, saved.receiptId);
      if (saved.idempotencyKey) {
        const rows = byKey.get(saved.idempotencyKey) ?? [];
        rows.push(saved);
        byKey.set(saved.idempotencyKey, rows);
      }
      byId.set(saved.receiptId, saved);
      append({ type: 'begin', record: saved });
      return clone(saved);
    },
    complete(receiptId, patch) {
      const current = byId.get(receiptId);
      if (!current) return null;
      const updated = { ...current, ...clone(patch) };
      byId.set(receiptId, updated);
      if (updated.idempotencyKey) {
        const rows = byKey.get(updated.idempotencyKey) ?? [];
        const index = rows.findIndex((row) => row.receiptId === receiptId);
        if (index >= 0) rows[index] = updated;
        else rows.push(updated);
        byKey.set(updated.idempotencyKey, rows);
      }
      if (updated.status !== 'running') releaseKey(receiptId);
      append({ type: 'update', receiptId, patch: clone(patch) });
      return clone(updated);
    },
    list({ tool = null, status = null, limit = 100 } = {}) {
      let rows = [...byId.values()].reverse();
      if (tool) rows = rows.filter((r) => r.tool === tool);
      if (status) rows = rows.filter((r) => r.status === status);
      return rows.slice(0, limit).map(clone);
    },
    close() {
      for (const receiptId of activeLocks.keys()) releaseKey(receiptId);
    },
  };
}

export function createSqliteStore(dbPath) {
  const DatabaseSync = loadDatabaseSync();
  const target = dbPath === ':memory:' ? ':memory:' : resolve(dbPath);
  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true });
  const db = new DatabaseSync(target);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS action_receipts (
      receipt_id TEXT PRIMARY KEY,
      idempotency_key TEXT,
      tool TEXT NOT NULL,
      status TEXT NOT NULL,
      risk TEXT NOT NULL,
      actor TEXT,
      args_digest TEXT NOT NULL,
      redacted_args_json TEXT NOT NULL,
      result_json TEXT,
      rollback_data_json TEXT,
      error_json TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      rolled_back_at TEXT,
      seq INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_action_receipts_running_idem
      ON action_receipts(idempotency_key)
      WHERE idempotency_key IS NOT NULL AND status = 'running';
    CREATE INDEX IF NOT EXISTS idx_action_receipts_idem ON action_receipts(idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_action_receipts_tool ON action_receipts(tool);
  `);

  let seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM action_receipts').get().m);

  function fromRow(row) {
    if (!row) return null;
    return {
      receiptId: row.receipt_id,
      idempotencyKey: row.idempotency_key,
      tool: row.tool,
      status: row.status,
      risk: row.risk,
      actor: row.actor,
      argsDigest: row.args_digest,
      redactedArgs: JSON.parse(row.redacted_args_json),
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      rollbackData: row.rollback_data_json ? JSON.parse(row.rollback_data_json) : undefined,
      error: row.error_json ? JSON.parse(row.error_json) : undefined,
      durationMs: row.duration_ms ?? undefined,
      createdAt: row.created_at,
      completedAt: row.completed_at ?? undefined,
      rolledBackAt: row.rolled_back_at ?? undefined,
    };
  }

  return {
    getById(receiptId) {
      const row = db.prepare('SELECT * FROM action_receipts WHERE receipt_id = ?').get(receiptId);
      return fromRow(row);
    },
    getByIdempotencyKey(key) {
      if (!key) return null;
      const row = db.prepare(`
        SELECT * FROM action_receipts
        WHERE idempotency_key = ?
        ORDER BY CASE status WHEN 'succeeded' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, seq DESC
        LIMIT 1
      `).get(key);
      return fromRow(row);
    },
    begin(record) {
      seq += 1;
      try {
        db.prepare(`
          INSERT INTO action_receipts (
            receipt_id, idempotency_key, tool, status, risk, actor,
            args_digest, redacted_args_json, result_json, rollback_data_json, error_json,
            duration_ms, created_at, completed_at, rolled_back_at, seq
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.receiptId,
          record.idempotencyKey ?? null,
          record.tool,
          record.status,
          record.risk ?? 'low',
          record.actor ?? null,
          record.argsDigest,
          JSON.stringify(record.redactedArgs ?? null),
          record.result !== undefined ? JSON.stringify(record.result) : null,
          record.rollbackData !== undefined ? JSON.stringify(record.rollbackData) : null,
          record.error !== undefined ? JSON.stringify(record.error) : null,
          record.durationMs ?? null,
          record.createdAt,
          record.completedAt ?? null,
          record.rolledBackAt ?? null,
          seq,
        );
      } catch (error) {
        if (String(error.message).includes('UNIQUE constraint failed')) {
          throw duplicateKeyError(record.idempotencyKey);
        }
        throw error;
      }
      return clone(record);
    },
    complete(receiptId, patch) {
      const current = this.getById(receiptId);
      if (!current) return null;
      const updated = { ...current, ...clone(patch) };
      db.prepare(`
        UPDATE action_receipts SET
          status = ?,
          result_json = ?,
          rollback_data_json = ?,
          error_json = ?,
          duration_ms = ?,
          completed_at = ?,
          rolled_back_at = ?
        WHERE receipt_id = ?
      `).run(
        updated.status,
        updated.result !== undefined ? JSON.stringify(updated.result) : null,
        updated.rollbackData !== undefined ? JSON.stringify(updated.rollbackData) : null,
        updated.error !== undefined ? JSON.stringify(updated.error) : null,
        updated.durationMs ?? null,
        updated.completedAt ?? null,
        updated.rolledBackAt ?? null,
        receiptId,
      );
      return updated;
    },
    list({ tool = null, status = null, limit = 100 } = {}) {
      const where = [];
      const params = [];
      if (tool) {
        where.push('tool = ?');
        params.push(tool);
      }
      if (status) {
        where.push('status = ?');
        params.push(status);
      }
      const sql = `SELECT * FROM action_receipts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`;
      params.push(limit);
      return db.prepare(sql).all(...params).map(fromRow);
    },
    close() {
      db.close();
    },
  };
}
