# mcp-action-guard

[English](README.md) · [快速上手](#快速上手) · [Agent Skill](SKILL.md) · [![CI](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/qiaoxun08/mcp-action-guard/actions/workflows/ci.yml) [![MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Node 22.13+](https://img.shields.io/badge/Node-%3E%3D22.13-339933.svg)

![mcp-action-guard 架构图](assets/architecture.svg)

**别再让 AI Agent 重复执行写操作、把密钥写进日志、或永久误删文件。**

`mcp-action-guard` 是一个 **零运行时依赖** 的 Node.js 22.13+ 库（附完整 `src/index.d.mts` 类型定义），只需包一层就能给任意 MCP / Agent 工具补齐工程安全边界：

- **幂等键、并发锁与参数冲突检测** — 重试自动回放原回执；并发重复调用直接拦截为 `ACTION_IN_PROGRESS`；同键换参数报 `IDEMPOTENCY_CONFLICT`。
- **防篡改 Dry-run 预览** — 开启 `requireDryRunForHighRisk: true` 后，同一参数摘要预览一次即可放行一次执行；预览后偷换参数仍会被 `POLICY_DENIED` 拦截。
- **敏感信息脱敏与账本自检** — 写入审计回执前递归遮罩 `token`、`secret`、`password`、`apiKey`、`Bearer ...`、`sk-...`，并可通过 `verify --store` 扫描账本零泄漏。
- **安全 CLI 与路径边界校验** — 显式二进制白名单、拒绝 Shell 元字符、真实路径防符号链接逃逸。
- **可回滚软删除账本** — `TrashLedger` 用 SHA-256 校验暂存被删文件，`guard.rollback(receiptId)` 原样恢复。
- **三种持久化存储** — Memory、追加写 JSONL、内置 `node:sqlite`（WAL 模式）。

## 为什么不直接手写 MCP Handler / `try/catch`？

| 安全能力 | 裸 MCP Handler | 手写 `try/catch` | **mcp-action-guard** |
| --- | :---: | :---: | :---: |
| 重试防重复写入 | 无 | 零散 | **幂等键 + 参数摘要** |
| 并发重复请求拦截 | 无 | 易竞态 | **同步 `inFlightKeys` 锁** |
| 高危操作必须先预览 | 无 | 无 | **摘要绑定的预览放行** |
| 阻止密钥进入审计日志 | 无 | 易遗漏 | **递归脱敏 + `verify` CLI** |
| 误删文件一键还原 | 永久删除 | 只能翻备份 | **SHA-256 `TrashLedger` + `rollback()`** |

## 1 秒跑通演示

```bash
# 直接从 GitHub 运行
npx github:qiaoxun08/mcp-action-guard demo

# 或作为依赖安装
npm install github:qiaoxun08/mcp-action-guard
```

```text
1) Dry-run preview : { action: 'soft-delete', target: 'draft.md' }
2) Execute         : succeeded replayed= false redacted= { path: 'draft.md', apiKey: '[REDACTED]' }
3) Retry (same key): succeeded replayed= true
4) Conflict check  : isError= true IDEMPOTENCY_CONFLICT
5) Rollback        : rolled_back restored= # Quarterly Notes
```

完整可运行示例见 [examples/mcp-file-agent.mjs](examples/mcp-file-agent.mjs)，账本扫描命令 `node bin/mcp-action-guard.mjs verify --store ./receipts.db`，Agent 使用指引见 [SKILL.md](SKILL.md)。

## 测试

```bash
npm test
```

## 许可

MIT © 2026 qiaoxun08
