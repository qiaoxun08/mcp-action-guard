import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ActionGuardError,
  canonicalJson,
  createActionGuard,
  createJsonlStore,
  createMemoryStore,
  redactSecrets,
  sha256Json,
} from '../src/index.mjs';
import { isSqliteAvailable, createSqliteStore } from '../src/stores.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('canonical hashes reject cycles and unsupported values without collisions', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), /circular/);
  assert.throws(() => canonicalJson(new Map([['a', 1]])), /JSON values/);
  assert.throws(() => sha256Json({ amount: Number.NaN }), /finite numbers/);
  assert.notEqual(sha256Json(new Date('2026-01-01T00:00:00Z')), sha256Json({}));
});

test('redaction covers common credential formats and recursive receipt fields', () => {
  const secret = redactSecrets({
    jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    aws: 'AKIAABCDEFGHIJKLMNOP',
    github: 'ghp_abcdefghijklmnopqrstuvwxyz123456',
    database: 'postgres://app:password@db.example/app',
    result: { nested: 'Bearer abcdefgh12345678', password: 'clear' },
  });
  assert.equal(secret.jwt, '[REDACTED]');
  assert.equal(secret.aws, '[REDACTED]');
  assert.equal(secret.github, '[REDACTED]');
  assert.match(secret.database, /^postgres:\/\/app:\[REDACTED\]@/);
  assert.equal(secret.result.nested, 'Bearer [REDACTED]');
  assert.equal(secret.result.password, '[REDACTED]');
});

test('unknown risk fails closed and high-risk previews are scoped to their actor', async () => {
  const guard = createActionGuard({ policy: { requireDryRunForHighRisk: true } });
  await assert.rejects(
    () => guard.execute({ tool: 'bad', risk: 'urgent' }, () => ({})),
    (error) => error instanceof ActionGuardError && error.code === 'VALIDATION_ERROR',
  );

  await guard.execute({ tool: 'erase', risk: 'high', actor: 'alice', dryRun: true }, () => ({}));
  await assert.rejects(
    () => guard.execute({ tool: 'erase', risk: 'high', actor: 'bob' }, () => ({})),
    (error) => error.code === 'POLICY_DENIED',
  );
  const receipt = await guard.execute({ tool: 'erase', risk: 'high', actor: 'alice' }, () => ({ ok: true }));
  assert.equal(receipt.status, 'succeeded');
});

test('handler results and rollback data are redacted before persistence', async () => {
  const store = createMemoryStore();
  const guard = createActionGuard({ store, rollbackHandlers: {} });
  const receipt = await guard.execute(
    {
      tool: 'capture',
      rollback(data) {
        return { restored: data };
      },
    },
    (_args, ctx) => {
      ctx.setRollbackData({ authorization: 'Bearer secret-value-123456' });
      return { token: 'sk-secret-value-123456', nested: { cookie: 'session-secret' } };
    },
  );
  assert.equal(receipt.result.token, '[REDACTED]');
  assert.equal(receipt.result.nested.cookie, '[REDACTED]');
  assert.equal(receipt.rollbackData.authorization, '[REDACTED]');
});

for (const [label, make] of [
  ['memory', () => createMemoryStore()],
  ['jsonl', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mag-audit-jsonl-'));
    return { store: createJsonlStore(join(dir, 'ledger.jsonl')), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }],
  ...(isSqliteAvailable() ? [['sqlite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mag-audit-sqlite-'));
    return { store: createSqliteStore(join(dir, 'ledger.db')), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }]] : []),
]) {
  test(`[${label}] store atomically rejects duplicate running idempotency keys`, () => {
    const made = make();
    const store = made.store ?? made;
    const record = {
      receiptId: 'running-1',
      idempotencyKey: 'same-key',
      tool: 'write',
      status: 'running',
      risk: 'low',
      actor: 'test',
      argsDigest: 'digest',
      redactedArgs: {},
      createdAt: new Date().toISOString(),
    };
    store.begin(record);
    assert.throws(
      () => store.begin({ ...record, receiptId: 'running-2' }),
      (error) => error instanceof ActionGuardError && error.code === 'IDEMPOTENCY_CONFLICT',
    );
    store.close();
    made.cleanup?.();
  });
}
