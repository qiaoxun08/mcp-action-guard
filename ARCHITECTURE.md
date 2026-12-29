# Architecture

```mermaid
flowchart LR
  Call["MCP / Agent call"] --> Gate["src/guard.mjs (policy + inFlightKeys)"]
  Gate --> Redact["src/redact.mjs"]
  Gate --> Preview["Digest-bound dry-run cache"]
  Gate --> Store["src/stores.mjs (Memory / JSONL / SQLite)"]
  Gate --> Handler["Tool handler + src/safe-cli.mjs"]
  Handler --> Trash["src/trash-ledger.mjs (SHA-256)"]
  Trash -.-> Rollback["guard.rollback(receiptId)"]
```

## Action guard and concurrency lock

`src/guard.mjs` wraps tool calls with policy checks (`blockedTools`, `maxRisk`, async `approve`), synchronous `inFlightKeys` locking (preventing parallel duplicate execution during async approval), and idempotency replay/conflict detection based on canonical JSON SHA-256 digests. For high-risk tools with `requireDryRunForHighRisk: true`, a `_dry_run: true` preview unlocks one matching execution bound to the exact argument digest. Idempotent replay is evaluated before preview consumption so retries of succeeded writes replay cleanly.

## Redaction and safe execution helpers

`src/redact.mjs` recursively strips secret keys and token patterns (`sk-...`, `Bearer ...`) before receipts hit any store. `src/safe-cli.mjs` provides `assertWithinRoot()` (blocking path traversal and symlink escapes) and `assertSafeArgv()` (requiring an explicit binary allowlist and rejecting shell metacharacters).

## Stores and SHA-256 rollback

`src/stores.mjs` ships three zero-dependency `ReceiptStore` backends: in-memory, append-only JSONL, and `node:sqlite` (`DatabaseSync`). `src/trash-ledger.mjs` implements soft deletes with SHA-256 verification on restore, refusing to overwrite existing files or restore corrupted blobs. `src/mcp.mjs` provides `wrapToolRegistry()` and `wrapMcpJsonRpcHandler()`.

## Quality boundary

`mcp-action-guard` has zero runtime dependencies and targets single-host Node.js 22.13+ processes. Type declarations live in `src/index.d.mts`. Receipts store redacted arguments only; the CLI `verify` command scans persisted stores for accidental unredacted token leaks.
