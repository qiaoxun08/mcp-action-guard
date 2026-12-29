import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  ActionGuardError,
  assertSafeArgv,
  assertWithinRoot,
  createActionGuard,
  createJsonlStore,
  createMemoryStore,
  createSqliteStore,
  createTrashLedger,
  redactSecrets,
  wrapMcpJsonRpcHandler,
  wrapToolRegistry,
} from '../src/index.mjs';

const BIN = resolve(import.meta.dirname, '..', 'bin', 'mcp-action-guard.mjs');

for (const [label, makeStore] of [
  ['memory', () => ({ store: createMemoryStore(), cleanup: () => {} })],
  [
    'jsonl',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'mag-jsonl-'));
      return {
        store: createJsonlStore(join(dir, 'ledger.jsonl')),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
  ],
  [
    'sqlite',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'mag-sqlite-'));
      return {
        store: createSqliteStore(join(dir, 'ledger.db')),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
  ],
]) {
  test(`[${label}] idempotency replay, conflict rejection, and redaction`, async () => {
    const { store, cleanup } = makeStore();
    try {
      const guard = createActionGuard({ store });
      let calls = 0;

      const args = { path: 'a.txt', apiKey: 'sk-synthetic-secret-value-999999', header: 'Bearer abcdefgh12345678' };
      const first = await guard.execute(
        { tool: 'email.send', args, idempotencyKey: 'k1' },
        async () => {
          calls += 1;
          return { sent: true };
        },
      );
      assert.equal(calls, 1);
      assert.equal(first.replayed, false);
      assert.equal(first.redactedArgs.apiKey, '[REDACTED]');
      assert.equal(first.redactedArgs.header, 'Bearer [REDACTED]');

      const second = await guard.execute(
        { tool: 'email.send', args, idempotencyKey: 'k1' },
        async () => {
          calls += 1;
          return { sent: true };
        },
      );
      assert.equal(calls, 1);
      assert.equal(second.replayed, true);
      assert.equal(second.receiptId, first.receiptId);

      await assert.rejects(
        () => guard.execute({ tool: 'email.send', args: { path: 'b.txt' }, idempotencyKey: 'k1' }, async () => ({})),
        (err) => err instanceof ActionGuardError && err.code === 'IDEMPOTENCY_CONFLICT',
      );
    } finally {
      store.close();
      cleanup();
    }
  });
}

test('jsonl store reloads receipts across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-restart-'));
  try {
    const file = join(dir, 'receipts.jsonl');
    const g1 = createActionGuard({ store: createJsonlStore(file) });
    const r1 = await g1.execute({ tool: 'task.create', args: { title: 'Hi' }, idempotencyKey: 'r-1' }, () => ({ id: 7 }));
    assert.equal(r1.status, 'succeeded');

    const g2 = createActionGuard({ store: createJsonlStore(file) });
    const r2 = await g2.execute({ tool: 'task.create', args: { title: 'Hi' }, idempotencyKey: 'r-1' }, () => {
      throw new Error('must not run twice');
    });
    assert.equal(r2.replayed, true);
    assert.equal(r2.result.id, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry-run, policy gates, in-flight lock, and retry after failure', async () => {
  const guard = createActionGuard({
    policy: {
      blockedTools: ['shell.rm'],
      maxRisk: 'high',
      requireDryRunForHighRisk: true,
    },
  });

  await assert.rejects(
    () => guard.execute({ tool: 'shell.rm' }, () => ({})),
    (err) => err.code === 'POLICY_DENIED',
  );
  await assert.rejects(
    () => guard.execute({ tool: 'db.drop', risk: 'critical' }, () => ({})),
    (err) => err.code === 'POLICY_DENIED',
  );
  await assert.rejects(
    () => guard.execute({ tool: 'file.delete', risk: 'high' }, () => ({})),
    (err) => err.code === 'POLICY_DENIED',
  );

  let invoked = false;
  const dry = await guard.execute(
    {
      tool: 'file.delete',
      risk: 'high',
      dryRun: true,
      describeDryRun: () => ({ deleteCount: 1 }),
    },
    () => {
      invoked = true;
    },
  );
  assert.equal(invoked, false);
  assert.equal(dry.status, 'dry_run');
  assert.deepEqual(dry.plan, { deleteCount: 1 });

  // Simulate an in-flight running receipt blocking concurrent duplicate call.
  guard.store.begin({
    receiptId: 'rcpt_inflight',
    idempotencyKey: 'busy-key',
    tool: 'job.run',
    status: 'running',
    risk: 'low',
    actor: 'test',
    argsDigest: 'abc',
    redactedArgs: {},
    createdAt: new Date().toISOString(),
  });
  await assert.rejects(
    () => guard.execute({ tool: 'job.run', idempotencyKey: 'busy-key' }, () => ({})),
    (err) => err.code === 'ACTION_IN_PROGRESS',
  );

  // Failed execution must allow retry under same idempotency key.
  await assert.rejects(
    () => guard.execute({ tool: 'flaky', idempotencyKey: 'f-1' }, () => { throw new Error('boom'); }),
    /boom/,
  );
  const retried = await guard.execute({ tool: 'flaky', idempotencyKey: 'f-1' }, () => ({ ok: true }));
  assert.equal(retried.status, 'succeeded');
  assert.equal(retried.replayed, false);
});

test('safe-CLI blocks unlisted binaries, shell metacharacters, and path escapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-cli-'));
  try {
    const inside = join(dir, 'doc.txt');
    const outsideDir = mkdtempSync(join(tmpdir(), 'mag-out-'));
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(inside, 'ok');
    writeFileSync(outsideFile, 'no');
    symlinkSync(outsideFile, join(dir, 'escape-link'));

    assert.deepEqual(
      assertSafeArgv('git', ['status', 'doc.txt'], { allowlist: ['git'], workspaceRoot: dir, pathArgIndices: [1] }),
      { binary: 'git', args: ['status', 'doc.txt'] },
    );
    assert.throws(() => assertSafeArgv('sh', ['-c', 'ls'], { allowlist: ['git'] }), (e) => e.code === 'UNSAFE_COMMAND');
    assert.throws(() => assertSafeArgv('git', ['status;rm -rf'], { allowlist: ['git'] }), (e) => e.code === 'UNSAFE_COMMAND');
    assert.throws(() => assertSafeArgv('git', ['$(whoami)'], { allowlist: ['git'] }), (e) => e.code === 'UNSAFE_COMMAND');
    assert.throws(() => assertWithinRoot('../outside.txt', dir), (e) => e.code === 'PATH_ESCAPE');
    assert.throws(() => assertWithinRoot('escape-link', dir), (e) => e.code === 'PATH_ESCAPE');
    rmSync(outsideDir, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TrashLedger soft-deletes, verifies SHA-256 on restore, and blocks double rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-trash-'));
  try {
    const target = join(dir, 'notes.md');
    writeFileSync(target, 'original bytes\n', 'utf8');
    const trash = createTrashLedger({ rootDir: dir });
    const guard = createActionGuard();

    const rcpt = await guard.execute(
      {
        tool: 'file.delete',
        args: { path: 'notes.md' },
        rollback: (data) => trash.restore(data.entryId),
      },
      (args, ctx) => {
        const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId });
        ctx.setRollbackData({ entryId: entry.entryId });
        return entry;
      },
    );

    assert.equal(existsSync(target), false);
    assert.equal(trash.list().length, 1);

    const undone = await guard.rollback(rcpt.receiptId);
    assert.equal(undone.status, 'rolled_back');
    assert.equal(readFileSync(target, 'utf8'), 'original bytes\n');

    await assert.rejects(
      () => guard.rollback(rcpt.receiptId),
      (err) => err.code === 'ALREADY_ROLLED_BACK',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrapToolRegistry and wrapMcpJsonRpcHandler expose guard controls cleanly', async () => {
  const guard = createActionGuard();
  let count = 0;
  const registry = wrapToolRegistry(
    [
      {
        name: 'note.append',
        description: 'Append text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        handler: (args) => {
          count += 1;
          return { count, text: args.text };
        },
      },
    ],
    guard,
  );

  const tools = registry.listTools();
  assert.ok(tools[0].inputSchema.properties._idempotency_key);
  assert.ok(tools[0].inputSchema.properties._dry_run);

  const r1 = await registry.callTool('note.append', { text: 'hello', _idempotency_key: 'm1' });
  const r2 = await registry.callTool('note.append', { text: 'hello', _idempotency_key: 'm1' });
  assert.equal(r1.isError, false);
  assert.equal(r2.structuredContent.replayed, true);
  assert.equal(count, 1);

  const rpc = wrapMcpJsonRpcHandler(
    async (req) => ({ ok: true, echoed: req.params.arguments }),
    guard,
  );
  const rpcRes = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo', arguments: { msg: 'hi', _idempotency_key: 'rpc-1' } },
  });
  assert.equal(rpcRes.result.isError, false);
  assert.deepEqual(rpcRes.result.structuredContent.result.echoed, { msg: 'hi' });
});

test('redactSecrets handles circular references safely', () => {
  const obj = { token: 'secret', nested: { ok: true } };
  obj.self = obj;
  const out = redactSecrets(obj);
  assert.equal(out.token, '[REDACTED]');
  assert.equal(out.self, '[Circular]');
});

test('CLI demo runs end-to-end successfully', () => {
  const output = execFileSync(process.execPath, [BIN, 'demo'], { encoding: 'utf8' });
  assert.match(output, /Dry-run preview/);
  assert.match(output, /replayed= true/);
  assert.match(output, /IDEMPOTENCY_CONFLICT/);
  assert.match(output, /rolled_back/);
});
