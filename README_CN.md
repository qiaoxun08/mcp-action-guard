[![mcp-action-guard — 给 MCP / AI Agent 工具加上幂等、预览、脱敏与 SHA-256 回滚](assets/cover.png)](https://demo.xunqiao.xyz/mcp-action-guard/?lang=zh)

[在线沙盒](https://demo.xunqiao.xyz/mcp-action-guard/?lang=zh)（[GitHub Pages 海外备用](https://qiaoxun08.github.io/mcp-action-guard/)） · [1 秒演示](#1-秒跑通演示) · [作为库使用](#作为库使用) · [MCP 示例](examples/guarded-mcp-server.mjs) · [Agent Skill](SKILL.md) · [更多项目](https://xunqiao.xyz/projects) · [English](README.md)

给 MCP 或 AI Agent 工具包一层，避免重试导致重复写入、密钥漏进审计日志，或文件被永久误删。零运行时依赖，支持 Node.js 20+（Memory/JSONL）及 22.13+（内置 SQLite），附完整 TypeScript 声明（`src/index.d.mts`）。

<p align="center">
  <img src="assets/terminal-demo.png" width="760" alt="mcp-action-guard 五步演示输出：预览、脱敏执行、幂等重放、冲突拦截与回滚">
</p>

## 1 秒跑通演示

```bash
npx mcp-action-guard demo
```

1. **预览** — `_dry_run: true` 返回执行计划，并签发绑定参数摘要的一次性预览令牌。
2. **执行与脱敏** — 实际只执行一次，落入 SQLite 账本前把 `apiKey` 替换为 `'[REDACTED]'`，并由 `TrashLedger` 备份被删文件。
3. **重放、冲突与回滚** — 重复 `req-001` 直接重放（`replayed= true`），复用 `req-001` 但修改参数会报 `IDEMPOTENCY_CONFLICT`，调用 `guard.rollback()` 按字节还原 `# Quarterly Notes`。

## 作为库使用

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

- **摘要绑定预览**：预览 `{ path: 'a.txt' }` 只放行一次完全相同参数的执行；预览后偷换参数仍会被 `POLICY_DENIED` 拦截。
- **并发防重入**：同步 `inFlightKeys` 锁在异步 `policy.approve` 等待期间也会拦截同 key 并发请求（`ACTION_IN_PROGRESS`）。
- **先重放再核销预览**：重试已经成功的高危操作时直接返回历史回执，不会要求重新预览。

## 直接挂载示例 MCP Server

[examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) 是一个零依赖 JSON-RPC 2.0 stdio MCP 服务，暴露 `note.write`、`note.delete`（高危操作，需先以相同参数执行 `_dry_run` 预览）和 `action.rollback`：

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

示例提示词：

> 先用 `_dry_run: true` 预览删除 `draft.md`，再用幂等键 `cleanup-1` 执行删除。如需恢复，请用返回的 `receiptId` 调用 `action.rollback`。

<details>
<summary>错误码、存储后端与 CLI 命令</summary>

[src/index.d.mts](src/index.d.mts) 定义的 `ActionGuardError` 错误码：

| 错误码 | 触发场景 |
| --- | --- |
| `IDEMPOTENCY_CONFLICT` | 同一幂等键被用于不同参数 |
| `ACTION_IN_PROGRESS` | 同一幂等键仍在执行中时收到并发请求 |
| `POLICY_DENIED` | 工具被禁用、风险超出 `maxRisk`、缺少或参数不匹配的预览、或自定义 `approve` 拒绝 |
| `UNSAFE_COMMAND` | `assertSafeArgv()` 发现不在白名单的命令或危险 Shell 字符 |
| `PATH_ESCAPE` | `assertWithinRoot()` 发现绝对路径、越界、空字节或符号链接逃逸 |
| `ROLLBACK_UNAVAILABLE` | 回执缺失、未注册回滚函数、回收站文件缺失或 SHA-256 校验失败 |
| `ALREADY_ROLLED_BACK` | 对同一回执或回收站记录重复回滚 |
| `VALIDATION_ERROR` | 工具定义非法、文件不存在、非常规文件或拒绝覆盖已存在文件 |

[src/stores.mjs](src/stores.mjs) 提供的存储后端：`createMemoryStore()`、`createJsonlStore(filePath)`、`createSqliteStore(dbPath)`。

| CLI 命令 | 用途 |
| --- | --- |
| `mcp-action-guard demo` | 在临时目录运行五步完整演示 |
| `mcp-action-guard ledger --store <file> [--tool <name>] [--json]` | 查看持久化回执记录 |
| `mcp-action-guard verify --store <file> [--json]` | 扫描持久化账本中是否遗留未脱敏的 `sk-...` 或 `Bearer ...`（发现泄露时退出码 `1`） |

</details>

## 代码导览

| 能力 | 实现 | 测试与示例 |
| --- | --- | --- |
| 核心守卫、策略与 `inFlightKeys` 锁 | [src/guard.mjs](src/guard.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| 回执存储（Memory / JSONL / SQLite） | [src/stores.mjs](src/stores.mjs) | [src/index.d.mts](src/index.d.mts) |
| SHA-256 软删除账本 | [src/trash-ledger.mjs](src/trash-ledger.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| 密钥递归脱敏 | [src/redact.mjs](src/redact.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| 安全参数与路径围栏 | [src/safe-cli.mjs](src/safe-cli.mjs) | [tests/guard.test.mjs](tests/guard.test.mjs) |
| MCP 工具与 JSON-RPC 包装器 | [src/mcp.mjs](src/mcp.mjs) | [examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) |

零运行时依赖；Memory/JSONL 存储支持 Node.js 20+（内置 `node:sqlite` 仅在 Node.js 22.13+ 调用时按需加载）。运行 `npm test` 验证全部测试。

[架构](ARCHITECTURE.md) · [贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [更新记录](CHANGELOG.md) · [MIT](LICENSE)

[![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/mcp-action-guard.svg)](https://www.npmjs.com/package/mcp-action-guard) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
