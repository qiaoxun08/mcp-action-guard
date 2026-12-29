import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createActionGuard,
  createJsonlStore,
  createSqliteStore,
  createTrashLedger,
  wrapToolRegistry,
} from '../src/index.mjs';
import { isSqliteAvailable } from '../src/stores.mjs';

const workspace = mkdtempSync(join(tmpdir(), 'mcp-guard-example-'));
try {
  writeFileSync(join(workspace, 'report.txt'), 'Important synthesis report\n', 'utf8');
  const trash = createTrashLedger({ rootDir: workspace });
  const guard = createActionGuard({
    store: isSqliteAvailable()
      ? createSqliteStore(':memory:')
      : createJsonlStore(join(workspace, 'receipts.jsonl')),
    policy: {
      maxRisk: 'high',
    },
  });

  const mcpTools = wrapToolRegistry(
    [
      {
        name: 'workspace.trash_file',
        description: 'Soft-delete a file so it can be rolled back later.',
        risk: 'high',
        describeDryRun: (args) => ({ willMoveToTrash: args.path }),
        handler: (args, ctx) => {
          const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId });
          ctx.setRollbackData({ entryId: entry.entryId });
          return entry;
        },
        rollback: (data) => trash.restore(data.entryId),
      },
    ],
    guard,
  );

  // 1. Dry-run preview
  const preview = await mcpTools.callTool('workspace.trash_file', { path: 'report.txt', _dry_run: true });
  console.log('Dry-run:', preview.structuredContent.plan);

  // 2. Execute once with idempotency key
  const exec1 = await mcpTools.callTool('workspace.trash_file', { path: 'report.txt', _idempotency_key: 'job-42' });
  // 3. Safe retry — never runs handler twice
  const exec2 = await mcpTools.callTool('workspace.trash_file', { path: 'report.txt', _idempotency_key: 'job-42' });
  console.log('First replayed?', exec1.structuredContent.replayed, '| Retry replayed?', exec2.structuredContent.replayed);

  // 4. Undo cleanly
  await guard.rollback(exec1.structuredContent.receiptId);
  console.log('Restored content:', readFileSync(join(workspace, 'report.txt'), 'utf8').trim());

  guard.store.close();
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
