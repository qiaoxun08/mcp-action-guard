# Changelog

## 0.1.0 - 2026-12-29

- Initial zero-dependency release with full TypeScript declarations (`src/index.d.mts`).
- Added idempotency replay, conflict rejection, in-flight locking, dry-run previews, policy approval hooks, and secret redaction.
- Added Memory, JSONL, and `node:sqlite` (WAL) receipt stores.
- Added `assertSafeArgv`, `assertWithinRoot`, `createTrashLedger` (SHA-256 soft-delete + rollback), `wrapToolRegistry`, and `wrapMcpJsonRpcHandler`.
- Added CLI (`demo`, `ledger`) and `SKILL.md`.
