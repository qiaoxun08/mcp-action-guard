# mcp-action-guard

Wrap an MCP or AI agent tool so retries never double-execute writes, secrets stay redacted out of receipts, and accidental file deletes can be rolled back byte for byte. Zero runtime dependencies, Node.js 22.13+, includes TypeScript declarations (`src/index.d.mts`).

[简体中文](README_CN.md) · [Runnable MCP server](examples/guarded-mcp-server.mjs) · [Agent Skill](SKILL.md) · [![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![mcp-action-guard architecture](assets/architecture.svg)

## Run the 1-second demo

```bash
npx github:qiaoxun08/mcp-action-guard demo
```

```text
1) Dry-run preview : { action: 'soft-delete', target: 'draft.md' }
2) Execute         : succeeded replayed= false redacted= { path: 'draft.md', apiKey: '[REDACTED]' }
3) Retry (same key): succeeded replayed= true
4) Conflict check  : isError= true IDEMPOTENCY_CONFLICT
5) Rollback        : rolled_back restored= # Quarterly Notes
```

## Plug in the example stdio MCP server

[examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) exposes `note.write`, `note.delete` (high-risk, requires matching `_dry_run` preview first), and `action.rollback` over JSON-RPC 2.0 stdio:

```json
{
  "mcpServers": {
    "guarded-notes": {
      "command": "node",
      "args": ["./examples/guarded-mcp-server.mjs", "--root", "./workspace"]
    }
  }
}
```

## Use as a library

```bash
npm install github:qiaoxun08/mcp-action-guard
```

```js
import { createActionGuard, createSqliteStore, createTrashLedger, wrapToolRegistry } from 'mcp-action-guard';

const trash = createTrashLedger({ rootDir: './workspace' });
const guard = createActionGuard({
  store: createSqliteStore('./receipts.db'),
  policy: { maxRisk: 'high', requireDryRunForHighRisk: true },
});

const mcp = wrapToolRegistry([
  {
    name: 'file.delete',
    risk: 'high',
    describeDryRun: (args) => ({ willSoftDelete: args.path }),
    handler: (args, ctx) => {
      const entry = trash.softDelete(args.path, { receiptId: ctx.receiptId });
      ctx.setRollbackData({ entryId: entry.entryId });
      return entry;
    },
    rollback: (data) => trash.restore(data.entryId),
  },
], guard);

await mcp.callTool('file.delete', { path: 'notes.md', _dry_run: true });
const res = await mcp.callTool('file.delete', { path: 'notes.md', _idempotency_key: 'req-42' });
await guard.rollback(res.structuredContent.receiptId);
```

- **Digest-bound dry-run**: previewing `{ path: 'a.txt' }` unlocks one execution for `{ path: 'a.txt' }` only; changing arguments after preview is still blocked with `POLICY_DENIED`.
- **Concurrent duplicate protection**: synchronous `inFlightKeys` rejects parallel calls with the same key even when `policy.approve` is async.
- **Receipt audit CLI**: `node bin/mcp-action-guard.mjs verify --store ./receipts.db` checks persisted receipts for unredacted `sk-...` or `Bearer ...` patterns.

[Guard](src/guard.mjs) · [Stores](src/stores.mjs) · [Trash ledger](src/trash-ledger.mjs) · [Safe CLI](src/safe-cli.mjs) · [MCP wrapper](src/mcp.mjs) · [Tests](tests/guard.test.mjs)

[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT](LICENSE)
