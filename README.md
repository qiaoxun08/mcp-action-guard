[![mcp-action-guard — Idempotency, dry-run previews, redaction and SHA-256 rollback for MCP tools](assets/cover.png)](https://demo.xunqiao.xyz/mcp-action-guard/?lang=en)

[Interactive sandbox](https://demo.xunqiao.xyz/mcp-action-guard/?lang=en) ([GitHub Pages overseas backup](https://qiaoxun08.github.io/mcp-action-guard/)) · [1-second demo](#run-the-1-second-demo) · [Use as a library](#use-as-a-library) · [MCP example](examples/guarded-mcp-server.mjs) · [Agent Skill](SKILL.md) · [All projects](https://xunqiao.xyz/projects) · [简体中文](README_CN.md)

Wrap an MCP or AI agent tool so retries never double-execute writes, secrets stay redacted out of receipts, and accidental file deletes can be rolled back byte for byte. Zero runtime dependencies, Node.js 20+ (Memory/JSONL) / 22.13+ (built-in SQLite), ships with TypeScript declarations (`src/index.d.mts`).

<p align="center">
  <img src="assets/terminal-demo.png" width="760" alt="Five-step mcp-action-guard demo: dry-run preview, redacted execute, idempotent replay, conflict block, and rollback">
</p>

## Run the 1-second demo

```bash
npx mcp-action-guard demo
```

1. **Preview** — `_dry_run: true` returns the plan and records a digest-bound preview token.
2. **Execute & redact** — runs once, strips `apiKey` to `'[REDACTED]'` in the SQLite receipt, and snapshots the deleted file in `TrashLedger`.
3. **Retry, conflict & undo** — repeating `req-001` replays (`replayed= true`), changing args under `req-001` fails with `IDEMPOTENCY_CONFLICT`, and `guard.rollback()` restores `# Quarterly Notes` byte for byte.

## Use as a library

```bash
npm install mcp-action-guard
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

- **Digest-bound dry-run**: previewing `{ path: 'a.txt' }` unlocks one execution for `{ path: 'a.txt' }` only; altering arguments after preview is blocked with `POLICY_DENIED`.
- **Concurrent duplicate protection**: synchronous `inFlightKeys` rejects parallel calls sharing the same key even while an async `policy.approve` hook is pending.
- **Replay before preview consumption**: retrying an already-succeeded high-risk call returns the saved receipt without asking for another dry-run.

## Plug in the example stdio MCP server

[examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) exposes `note.write`, `note.delete` (high-risk, requires a matching `_dry_run` preview), and `action.rollback` over JSON-RPC 2.0 stdio:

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

Example prompt:

> Preview deleting `draft.md` with `_dry_run: true`, then delete it using idempotency key `cleanup-1`. If you need to recover it, call `action.rollback` with the returned `receiptId`.

<details>
<summary>Error codes, storage backends, and CLI commands</summary>

Error codes exported via `ActionGuardError` in [src/index.d.mts](src/index.d.mts):

| Code | Trigger |
| --- | --- |
| `IDEMPOTENCY_CONFLICT` | Same idempotency key reused with different arguments |
| `ACTION_IN_PROGRESS` | Parallel call arrived while the same key is still running |
| `POLICY_DENIED` | Blocked tool, risk above `maxRisk`, missing/mismatched dry-run preview, or custom `approve` denial |
| `UNSAFE_COMMAND` | Binary outside allowlist or forbidden shell characters in `assertSafeArgv()` |
| `PATH_ESCAPE` | Absolute path, traversal, NUL byte, or symlink escaping root in `assertWithinRoot()` |
| `ROLLBACK_UNAVAILABLE` | Missing receipt, missing rollback handler/blob, or SHA-256 mismatch on restore |
| `ALREADY_ROLLED_BACK` | Rollback or trash restore invoked more than once |
| `VALIDATION_ERROR` | Invalid tool definition, missing file, non-regular file, or overwrite refused |

Storage backends in [src/stores.mjs](src/stores.mjs): `createMemoryStore()`, `createJsonlStore(filePath)`, and `createSqliteStore(dbPath)`.

| CLI command | Purpose |
| --- | --- |
| `mcp-action-guard demo` | Run the 5-step in-temp-dir walkthrough |
| `mcp-action-guard ledger --store <file> [--tool <name>] [--json]` | List persisted receipts |
| `mcp-action-guard verify --store <file> [--json]` | Scan persisted receipts for unredacted `sk-...` or `Bearer ...` patterns (exits `1` on leaks) |

</details>

## Code map

| Capability | Implementation | Tests / Examples |
| --- | --- | --- |
| Guard, policy & `inFlightKeys` lock | [src/guard.mjs](src/guard.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| Receipt stores (Memory / JSONL / SQLite) | [src/stores.mjs](src/stores.mjs) | [src/index.d.mts](src/index.d.mts) |
| SHA-256 soft-delete trash ledger | [src/trash-ledger.mjs](src/trash-ledger.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| Secret redaction | [src/redact.mjs](src/redact.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| Safe argv & workspace path confinement | [src/safe-cli.mjs](src/safe-cli.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| MCP tool & JSON-RPC wrappers | [src/mcp.mjs](src/mcp.mjs) | [examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) |

Zero runtime dependencies; Node.js 20+ for Memory/JSONL stores (built-in `node:sqlite` lazy-loaded on Node.js 22.13+). Run `npm test` to verify all tests and `npx tsc --noEmit --strict` on `src/index.d.mts`.

[Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

[![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/mcp-action-guard.svg)](https://www.npmjs.com/package/mcp-action-guard) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
