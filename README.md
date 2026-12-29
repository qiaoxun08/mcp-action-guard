# mcp-action-guard

[中文说明](README_CN.md) · [Quick Start](#quick-start) · [Agent Skill](SKILL.md) · [![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Node 22.13+](https://img.shields.io/badge/Node-%3E%3D22.13-339933.svg)

![mcp-action-guard architecture](assets/architecture.svg)

**Stop letting AI agents double-execute writes, leak tokens into logs, or permanently delete files.**

`mcp-action-guard` is a **zero-dependency** Node.js 22.13+ library (with TypeScript declarations in `src/index.d.mts`) that wraps any MCP or agent tool in one place to add:

- **Idempotency keys, in-flight locks & conflict detection** — retries replay the original receipt instead of running side effects twice; concurrent duplicate calls throw `ACTION_IN_PROGRESS`; reusing a key with different arguments throws `IDEMPOTENCY_CONFLICT`.
- **Dry-run previews with digest binding** — every wrapped tool accepts `_dry_run: true`. With `requireDryRunForHighRisk: true`, a matching preview unlocks **one** execution for those exact arguments (bait-and-switch with changed args is still blocked!).
- **Secret redaction + ledger verifier** — recursively masks tokens, passwords, API keys, `Bearer ...`, and `sk-...` strings before persistence; verify existing stores with `verify --store`.
- **Safe-CLI & path confinement** — explicit binary allowlist, shell-metacharacter rejection, and canonical `realpath` checks defending against symlink escapes.
- **Reversible soft-delete ledger** — `TrashLedger` moves files into SHA-256 verified trash blobs so `guard.rollback(receiptId)` restores exact original bytes.
- **Pluggable receipt stores** — Memory, append-only JSONL, or built-in `node:sqlite` (WAL mode).

## Why not raw MCP handlers or manual `try/catch`?

| Safety guarantee | Raw MCP handler | Manual `try/catch` | **mcp-action-guard** |
| --- | :---: | :---: | :---: |
| Prevent double writes on retry | No | Ad-hoc | **Idempotency key + `argsDigest`** |
| Block concurrent duplicate calls | No | Race-prone | **Synchronous `inFlightKeys` lock** |
| Dry-run required & tamper-proof | No | No | **Digest-bound preview token** |
| Stop leaking tokens to audit logs | No | Easy to miss | **Recursive redaction + `verify` CLI** |
| Undo accidental file deletes | Permanent `rm` | Backup only | **SHA-256 `TrashLedger` + `rollback()`** |

## Try the demo in 1 second

```bash
# Directly from GitHub (zero install)
npx github:qiaoxun08/mcp-action-guard demo

# Or install into your project
npm install github:qiaoxun08/mcp-action-guard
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

// 1. Preview first (authorizes this exact argument digest once)
await mcp.callTool('file.delete', { path: 'notes.md', _dry_run: true });

// 2. Execute with idempotency protection
const res = await mcp.callTool('file.delete', { path: 'notes.md', _idempotency_key: 'req-42' });

// 3. Undo anytime
await guard.rollback(res.structuredContent.receiptId);
```

See [examples/mcp-file-agent.mjs](examples/mcp-file-agent.mjs) for a runnable end-to-end example and [SKILL.md](SKILL.md) for agent integration instructions.

## Inspect & verify receipts from the CLI

```bash
node bin/mcp-action-guard.mjs ledger --store ./receipts.db
node bin/mcp-action-guard.mjs verify --store ./receipts.db
```

## Development

```bash
npm test
```

## License

MIT © 2026 qiaoxun08
