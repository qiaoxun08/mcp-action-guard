import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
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

export function createMemoryStore() {
  const byId = new Map();
  const byKey = new Map();

  return {
    getById(receiptId) {
      return clone(byId.get(receiptId) ?? null);
    },
    getByIdempotencyKey(key) {
      if (!key) return null;
      const id = byKey.get(key);
      return id ? clone(byId.get(id) ?? null) : null;
    },
    begin(record) {
      const saved = clone(record);
      byId.set(saved.receiptId, saved);
      if (saved.idempotencyKey) byKey.set(saved.idempotencyKey, saved.receiptId);
      return clone(saved);
    },
    complete(receiptId, patch) {
      const current = byId.get(receiptId);
      if (!current) return null;
      const updated = { ...current, ...clone(patch) };
      byId.set(receiptId, updated);
      if (updated.idempotencyKey) byKey.set(updated.idempotencyKey, receiptId);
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

  if (existsSync(target)) {
    const content = readFileSync(target, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed);
      if (event.type === 'begin') {
        byId.set(event.record.receiptId, event.record);
        if (event.record.idempotencyKey) byKey.set(event.record.idempotencyKey, event.record.receiptId);
      } else if (event.type === 'update') {
        const current = byId.get(event.receiptId);
        if (current) {
          const updated = { ...current, ...event.patch };
          byId.set(event.receiptId, updated);
          if (updated.idempotencyKey) byKey.set(updated.idempotencyKey, event.receiptId);
        }
      }
    }
  }

  function append(event) {
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, JSON.stringify(event) + '\n', 'utf8');
  }

  return {
    getById(receiptId) {
      return clone(byId.get(receiptId) ?? null);
    },
    getByIdempotencyKey(key) {
      if (!key) return null;
      const id = byKey.get(key);
      return id ? clone(byId.get(id) ?? null) : null;
    },
    begin(record) {
      const saved = clone(record);
      byId.set(saved.receiptId, saved);
      if (saved.idempotencyKey) byKey.set(saved.idempotencyKey, saved.receiptId);
      append({ type: 'begin', record: saved });
      return clone(saved);
    },
    complete(receiptId, patch) {
      const current = byId.get(receiptId);
      if (!current) return null;
      const updated = { ...current, ...clone(patch) };
      byId.set(receiptId, updated);
      if (updated.idempotencyKey) byKey.set(updated.idempotencyKey, receiptId);
      append({ type: 'update', receiptId, patch: clone(patch) });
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
      const row = db
        .prepare('SELECT * FROM action_receipts WHERE idempotency_key = ? ORDER BY seq DESC LIMIT 1')
        .get(key);
      return fromRow(row);
    },
    begin(record) {
      seq += 1;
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
