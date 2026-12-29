import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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

import { isSqliteAvailable } from '../src/stores.mjs';

const BIN = resolve(import.meta.dirname, '..', 'bin', 'mcp-action-guard.mjs');
const HAS_SQLITE = isSqliteAvailable();

const storeFactories = [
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
];
if (HAS_SQLITE) {
  storeFactories.push([
    'sqlite',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'mag-sqlite-'));
      return {
        store: createSqliteStore(join(dir, 'ledger.db')),
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    },
  ]);
}

for (const [label, makeStore] of storeFactories) {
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

test('dry-run preview authorizes matching high-risk execution but rejects bait-and-switch', async () => {
  const guard = createActionGuard({
    policy: { maxRisk: 'high', requireDryRunForHighRisk: true },
  });
  const mcp = wrapToolRegistry(
    [
      {
        name: 'file.delete',
        risk: 'high',
        describeDryRun: (args) => ({ target: args.path }),
        handler: (args) => ({ deleted: args.path }),
      },
    ],
    guard,
  );

  // Without preview -> denied
  const blocked = await mcp.callTool('file.delete', { path: 'a.txt' });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.code, 'POLICY_DENIED');

  // Preview a.txt
  const dry = await mcp.callTool('file.delete', { path: 'a.txt', _dry_run: true });
  assert.equal(dry.isError, false);

  // Bait-and-switch to b.txt -> MUST still be denied
  const switched = await mcp.callTool('file.delete', { path: 'b.txt' });
  assert.equal(switched.isError, true);
  assert.equal(switched.structuredContent.code, 'POLICY_DENIED');

  // Execute matching a.txt -> allowed once and consumes preview
  const ok = await mcp.callTool('file.delete', { path: 'a.txt' });
  assert.equal(ok.isError, false);
  assert.equal(ok.structuredContent.result.deleted, 'a.txt');

  // Re-executing without a new preview -> denied again
  const second = await mcp.callTool('file.delete', { path: 'a.txt' });
  assert.equal(second.isError, true);
  assert.equal(second.structuredContent.code, 'POLICY_DENIED');
});

test('concurrent Promise.all calls with async approve hook block duplicate via inFlightKeys', async () => {
  const guard = createActionGuard({
    policy: {
      approve: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return true;
      },
    },
  });
  let runs = 0;
  const results = await Promise.allSettled([
    guard.execute({ tool: 'charge', args: { amt: 10 }, idempotencyKey: 'c-1' }, async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { charged: true };
    }),
    guard.execute({ tool: 'charge', args: { amt: 10 }, idempotencyKey: 'c-1' }, async () => {
      runs += 1;
      return { charged: true };
    }),
  ]);
  assert.equal(runs, 1);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, ['fulfilled', 'rejected']);
  const rej = results.find((r) => r.status === 'rejected');
  assert.equal(rej.reason.code, 'ACTION_IN_PROGRESS');
});

test('CLI verify command passes on redacted ledger', { skip: !HAS_SQLITE ? 'node:sqlite requires Node >=22.13.0' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-verify-'));
  try {
    const dbPath = join(dir, 'receipts.db');
    const store = createSqliteStore(dbPath);
    const guard = createActionGuard({ store });
    await guard.execute(
      { tool: 'api.call', args: { apiKey: 'sk-synthetic-secret-token-99999', auth: 'Bearer abcdefgh12345678' } },
      () => ({ ok: true }),
    );
    store.close();
    const out = execFileSync(process.execPath, [BIN, 'verify', '--store', dbPath, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checked, 1);
    assert.equal(parsed.leaks.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI verify command passes on redacted JSONL ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mag-verify-jsonl-'));
  try {
    const file = join(dir, 'receipts.jsonl');
    const store = createJsonlStore(file);
    const guard = createActionGuard({ store });
    await guard.execute(
      { tool: 'api.call', args: { apiKey: 'sk-synthetic-secret-token-99999', auth: 'Bearer abcdefgh12345678' } },
      () => ({ ok: true }),
    );
    store.close();
    const out = execFileSync(process.execPath, [BIN, 'verify', '--store', file, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checked, 1);
    assert.equal(parsed.leaks.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guarded stdio MCP server enforces dry-run preview, idempotent retry, and rollback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mag-mcp-srv-'));
  const serverPath = resolve(import.meta.dirname, '..', 'examples', 'guarded-mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`Timeout on ${method}`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'mcp-action-guard-example');

    const listed = await rpc(2, 'tools/list');
    assert.equal(listed.result.tools.length, 3);

    const written = await rpc(3, 'tools/call', {
      name: 'note.write',
      arguments: { path: 'plan.md', content: 'Keep me safe\n', _idempotency_key: 'w1' },
    });
    assert.equal(written.result.isError, false);
    assert.equal(readFileSync(join(root, 'plan.md'), 'utf8'), 'Keep me safe\n');

    const blocked = await rpc(4, 'tools/call', {
      name: 'note.delete',
      arguments: { path: 'plan.md' },
    });
    assert.equal(blocked.result.isError, true);
    assert.equal(blocked.result.structuredContent.code, 'POLICY_DENIED');

    const preview = await rpc(5, 'tools/call', {
      name: 'note.delete',
      arguments: { path: 'plan.md', _dry_run: true },
    });
    assert.equal(preview.result.isError, false);
    assert.equal(preview.result.structuredContent.status, 'dry_run');

    const del1 = await rpc(6, 'tools/call', {
      name: 'note.delete',
      arguments: { path: 'plan.md', _idempotency_key: 'd1' },
    });
    assert.equal(del1.result.isError, false);
    assert.equal(existsSync(join(root, 'plan.md')), false);

    const del2 = await rpc(7, 'tools/call', {
      name: 'note.delete',
      arguments: { path: 'plan.md', _idempotency_key: 'd1' },
    });
    assert.equal(del2.result.structuredContent.replayed, true);

    const undone = await rpc(8, 'tools/call', {
      name: 'action.rollback',
      arguments: { receiptId: del1.result.structuredContent.receiptId },
    });
    assert.equal(undone.result.isError, false);
    assert.equal(readFileSync(join(root, 'plan.md'), 'utf8'), 'Keep me safe\n');
  } finally {
    child.stdin.end();
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});
