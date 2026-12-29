---
name: mcp-action-guard
description: >-
  Add idempotency, dry-run previews, secret redaction, safe-CLI argv guards,
  and reversible soft-delete rollback to MCP or AI agent tools with zero runtime dependencies.
---

# mcp-action-guard

Use this package whenever an agent tool performs side effects (file edits/deletes,
emails, tickets, database writes, or external CLI calls).

## Pattern

1. Pick a receipt store: `createSqliteStore('./receipts.db')` (recommended), `createJsonlStore('./receipts.jsonl')`, or `createMemoryStore()`.
2. Create a guard via `createActionGuard({ store, policy })`.
3. Wrap MCP tools via `wrapToolRegistry(tools, guard)` so every tool automatically accepts `_idempotency_key` and `_dry_run`.
4. For file deletion, use `createTrashLedger({ rootDir })` and save `{ entryId }` with `ctx.setRollbackData(...)`.
5. For subprocess execution, validate commands with `assertSafeArgv(bin, args, { allowlist, workspaceRoot, pathArgIndices })` and never invoke a shell.
6. Run `npm test` to verify all stores, conflict detection, redaction, and rollback invariants.
