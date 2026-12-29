# mcp-action-guard

给 MCP 或 AI Agent 工具包一层，避免重试导致重复写入、密钥漏进审计日志、或文件被永久误删。零运行时依赖，Node.js 22.13+，附完整 TypeScript 声明（`src/index.d.mts`）。

[English](README.md) · [可运行 MCP 示例](examples/guarded-mcp-server.mjs) · [Agent Skill](SKILL.md) · [![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![mcp-action-guard 架构图](assets/architecture.svg)

## 1 秒跑通演示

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

## 直接挂载示例 MCP Server

[examples/guarded-mcp-server.mjs](examples/guarded-mcp-server.mjs) 是一个零依赖 JSON-RPC 2.0 stdio MCP 服务，暴露 `note.write`、`note.delete`（高危操作，必须先以相同参数执行 `_dry_run` 预览）和 `action.rollback`：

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

## 安装使用

```bash
npm install github:qiaoxun08/mcp-action-guard
```

- **摘要绑定预览**：预览 `{ path: 'a.txt' }` 后只放行一次完全相同参数的执行；预览后偷换参数仍会被 `POLICY_DENIED` 拦截。
- **并发防重入**：同步 `inFlightKeys` 锁在异步 `policy.approve` 期间也会拦下并发重复请求（`ACTION_IN_PROGRESS`）。
- **账本密钥自检**：`node bin/mcp-action-guard.mjs verify --store ./receipts.db` 可扫描持久化账本中是否有未脱敏的 `sk-...` 或 `Bearer ...`。

[核心守卫](src/guard.mjs) · [存储后端](src/stores.mjs) · [软删除账本](src/trash-ledger.mjs) · [安全 CLI](src/safe-cli.mjs) · [MCP 包装器](src/mcp.mjs) · [测试](tests/guard.test.mjs)

[更新记录](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [MIT](LICENSE)
