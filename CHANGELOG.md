# Changelog

## 0.1.1 - 2026-12-30

- Escaped ledger values rendered in the interactive viewer to prevent XSS.
- Recursively redacted handler `result`, `rollbackData`, `dryRun` plans, and `rollbackResult`, and expanded secret detection patterns (Basic auth, JWT, AWS AKIA, GitHub/Slack/npm/Google tokens, database URLs).
- Rejected circular structures, non-finite numbers, and unsupported non-JSON objects in `canonicalJson` / `sha256Json` to prevent crashes and digest collisions.
- Failed closed on unknown `risk` / `maxRisk` values, scoped dry-run previews to actor/tenant/session, and bounded preview caches with TTL eviction.
- Enforced atomic idempotency reservation across JSONL lock files and a SQLite partial unique index on running keys.

## 0.1.0 - 2026-12-29

- Initial zero-dependency release with full TypeScript declarations (`src/index.d.mts`).
- Added idempotency replay, conflict rejection, in-flight locking, dry-run previews, policy approval hooks, and secret redaction.
- Added Memory, JSONL, and `node:sqlite` (WAL) receipt stores.
- Added `assertSafeArgv`, `assertWithinRoot`, `createTrashLedger` (SHA-256 soft-delete + rollback), `wrapToolRegistry`, and `wrapMcpJsonRpcHandler`.
- Added CLI (`demo`, `ledger`) and `SKILL.md`.
