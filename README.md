# mcp-action-guard

[中文说明](README_CN.md)

![mcp-action-guard architecture](assets/architecture.svg)

**Stop letting AI agents double-execute writes, leak tokens into logs, or permanently delete files.**

`mcp-action-guard` is a zero-dependency Node.js 22+ library (with TypeScript types) that wraps any MCP or agent tool in one place to add:

- **Idempotency keys & conflict detection** — retries replay the original receipt instead of running side effects twice; reusing a key with different arguments throws `IDEMPOTENCY_CONFLICT`.
- **Dry-run previews** — every wrapped tool accepts `_dry_run: true` to return a plan without touching state.
- **Secret redaction** — recursively masks tokens, passwords, API keys, `Bearer ...`, and `sk-...` strings before persisting audit receipts.
- **Safe-CLI & path confinement** — explicit binary allowlist, shell-metacharacter rejection, and canonical `realpath` checks defending against symlink escapes.
- **Reversible soft-delete ledger** — `TrashLedger` moves files into content-verified trash blobs (`SHA-256`) so `guard.rollback(receiptId)` restores exact original bytes.
- **Pluggable receipt stores** — Memory, append-only JSONL, or built-in `node:sqlite` (WAL mode).

## Try the demo in 1 second

```bash
node bin/mcp-action-guard.mjs demo
```

```text
1) Dry-run preview : { action: 'soft-delete', target: 'draft.md' }
2) Execute         : succeeded replayed= false redacted= { path: 'draft.md', apiKey: '[REDACTED]' }
3) Retry (same key): succeeded replayed= true
4) Conflict check  : isError= true IDEMPOTENCY_CONFLICT
5) Rollback        : rolled_back restored= # Quarterly Notes
```

## Quick Start

```js
import {
  createActionGuard,
  createSqliteStore,
  createTrashLedger,
  wrapToolRegistry,
} from 'mcp-action-guard';

const trash = createTrashLedger({ rootDir: './workspace' });
const guard = createActionGuard({
  store: createSqliteStore('./receipts.db'),
  policy: {
    maxRisk: 'high',
    requireDryRunForHighRisk: true,
  },
});

const mcp = wrapToolRegistry(
  [
    {
      name: 'file.delete',
      description: 'Move a file to reversible trash.',
      risk: 'high',
      describeDryRun: (args) => ({ willSoftDelete: args.path }),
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

// Preview first
await mcp.callTool('file.delete', { path: 'notes.md', _dry_run: true });

// Execute with idempotency protection
const res = await mcp.callTool('file.delete', { path: 'notes.md', _idempotency_key: 'req-42' });

// Undo anytime
await guard.rollback(res.structuredContent.receiptId);
```

See [examples/mcp-file-agent.mjs](examples/mcp-file-agent.mjs) for a runnable end-to-end example and [SKILL.md](SKILL.md) for agent integration instructions.

## Inspect receipts from the CLI

```bash
node bin/mcp-action-guard.mjs ledger --store ./receipts.db
node bin/mcp-action-guard.mjs ledger --store ./receipts.jsonl --json
```

## Development

```bash
npm test
```

## License

MIT © 2026 qiaoxun08
