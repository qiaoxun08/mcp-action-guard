#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createActionGuard,
  createJsonlStore,
  createSqliteStore,
  createTrashLedger,
  wrapToolRegistry,
} from '../src/index.mjs';
import { isSqliteAvailable } from '../src/stores.mjs';

const VERSION = '0.1.1';
const USAGE = `mcp-action-guard v${VERSION}
Idempotency, dry-run, redaction, safe-CLI, and soft-delete rollback for MCP / AI agent tools.

Usage:
  mcp-action-guard demo
  mcp-action-guard ledger --store <file.db|file.jsonl> [--tool <name>] [--json]
  mcp-action-guard verify --store <file.db|file.jsonl> [--json]
  mcp-action-guard --help | --version
`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function openStore(storePath) {
  const abs = resolve(storePath);
  if (abs.endsWith('.jsonl') || abs.endsWith('.ndjson')) {
    return createJsonlStore(abs);
  }
  return createSqliteStore(abs);
}

async function runDemo() {
  const work = mkdtempSync(join(tmpdir(), 'mcp-action-guard-demo-'));
  try {
    const notePath = join(work, 'draft.md');
    writeFileSync(notePath, '# Quarterly Notes\nImportant draft.\n', 'utf8');

    const trash = createTrashLedger({ rootDir: work });
    const store = isSqliteAvailable()
      ? createSqliteStore(join(work, 'receipts.db'))
      : createJsonlStore(join(work, 'receipts.jsonl'));
    const guard = createActionGuard({ store });

    const registry = wrapToolRegistry(
      [
        {
          name: 'file.delete',
          description: 'Move a workspace file into the reversible trash ledger.',
          risk: 'high',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              apiKey: { type: 'string' },
            },
            required: ['path'],
          },
          describeDryRun: (args) => ({ action: 'soft-delete', target: args.path }),
          handler: (args, ctx) => {
            const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId, reason: 'agent cleanup' });
            ctx.setRollbackData({ entryId: entry.entryId });
            return { movedToTrash: true, entryId: entry.entryId, sha256: entry.sha256.slice(0, 12) };
          },
          rollback: (data) => trash.restore(data.entryId),
        },
      ],
      guard,
    );

    const sampleArgs = { path: 'draft.md', apiKey: 'sk-synthetic-demo-token-123456' };

    const dry = await registry.callTool('file.delete', { ...sampleArgs, _dry_run: true });
    console.log('1) Dry-run preview :', dry.structuredContent.plan);

    const first = await registry.callTool('file.delete', { ...sampleArgs, _idempotency_key: 'req-001' });
    console.log('2) Execute         :', first.structuredContent.status, 'replayed=', first.structuredContent.replayed, 'redacted=', first.structuredContent.redactedArgs);

    const replay = await registry.callTool('file.delete', { ...sampleArgs, _idempotency_key: 'req-001' });
    console.log('3) Retry (same key):', replay.structuredContent.status, 'replayed=', replay.structuredContent.replayed);

    const conflict = await registry.callTool('file.delete', {
      path: 'other.md',
      _idempotency_key: 'req-001',
    });
    console.log('4) Conflict check  :', 'isError=', conflict.isError, conflict.structuredContent.code);

    const undone = await guard.rollback(first.structuredContent.receiptId);
    console.log('5) Rollback        :', undone.status, 'restored=', readFileSync(notePath, 'utf8').split('\n')[0]);

    guard.store.close();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(VERSION);
    return;
  }

  const command = args[0];
  const flags = parseFlags(args);

  if (command === 'demo') {
    await runDemo();
    return;
  }

  if (command === 'ledger') {
    if (typeof flags.store !== 'string') throw new Error('ledger requires --store <file.db|file.jsonl>');
    const store = openStore(flags.store);
    try {
      const rows = store.list({ tool: typeof flags.tool === 'string' ? flags.tool : null });
      if (flags.json) {
        console.log(JSON.stringify(rows, null, 2));
      } else {
        for (const r of rows) {
          console.log(`${r.receiptId}  ${r.status.padEnd(11)}  ${r.tool}  key=${r.idempotencyKey ?? '-'}`);
        }
        console.log(`Total receipts: ${rows.length}`);
      }
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'verify') {
    if (typeof flags.store !== 'string') throw new Error('verify requires --store <file.db|file.jsonl>');
    const store = openStore(flags.store);
    try {
      const rows = store.list({ limit: 10000 });
      const leakPattern = /\bsk-[A-Za-z0-9_-]{12,}\b|\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i;
      const leaks = [];
      for (const row of rows) {
        const serialized = JSON.stringify({ args: row.redactedArgs, error: row.error });
        if (leakPattern.test(serialized)) {
          leaks.push({ receiptId: row.receiptId, tool: row.tool });
        }
      }
      if (flags.json) {
        console.log(JSON.stringify({ ok: leaks.length === 0, checked: rows.length, leaks }, null, 2));
      } else if (leaks.length === 0) {
        console.log(`PASS  checked ${rows.length} receipts · 0 unredacted secret patterns`);
      } else {
        console.log(`FAIL  checked ${rows.length} receipts · ${leaks.length} potential leaks`);
        for (const leak of leaks) console.log(`  - ${leak.receiptId} (${leak.tool})`);
      }
      if (leaks.length > 0) process.exitCode = 1;
    } finally {
      store.close();
    }
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
