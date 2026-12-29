import {
  assertSafeArgv,
  createActionGuard,
  createSqliteStore,
  createTrashLedger,
  wrapToolRegistry,
} from '../src/index.mjs';

const store = createSqliteStore(':memory:');
const guard = createActionGuard({
  store,
  policy: { maxRisk: 'high', requireDryRunForHighRisk: true },
});
const trash = createTrashLedger({ rootDir: '.' });

assertSafeArgv('git', ['status'], { allowlist: ['git'] });

const registry = wrapToolRegistry(
  [
    {
      name: 'demo.trash',
      risk: 'high',
      handler: (args: { path: string }, ctx) => {
        const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId });
        ctx.setRollbackData({ entryId: entry.entryId });
        return entry;
      },
      rollback: (data) => trash.restore((data as { entryId: string }).entryId),
    },
  ],
  guard,
);

void registry.listTools();
void guard.rollback('rcpt_123');
