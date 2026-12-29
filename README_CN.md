# mcp-action-guard

[English](README.md)

![mcp-action-guard 架构图](assets/architecture.svg)

**别再让 AI Agent 重复执行写操作、把密钥写进日志、或永久误删文件。**

`mcp-action-guard` 是一个零运行时依赖的 Node.js 22+ 库（附完整 TypeScript 类型定义），只需包一层就能给任意 MCP / Agent 工具补齐工程安全边界：

- **幂等键与参数冲突检测** — 网络重试自动回放原回执，不重复产生副作用；同键换参数直接报 `IDEMPOTENCY_CONFLICT`。
- **Dry-run 预览** — 所有包装后的工具自动支持 `_dry_run: true`，只返回执行计划不改数据。
- **敏感信息自动脱敏** — 写入审计回执前递归遮罩 `token`、`secret`、`password`、`apiKey`、`Bearer ...`、`sk-...`。
- **安全 CLI 与路径边界校验** — 显式二进制白名单、拒绝 Shell 元字符、真实路径防符号链接逃逸。
- **可回滚软删除账本** — `TrashLedger` 用 SHA-256 校验暂存被删文件，`guard.rollback(receiptId)` 原样恢复。
- **三种持久化存储** — Memory、追加写 JSONL、内置 `node:sqlite`（WAL 模式）。

## 1 秒跑通演示

```bash
node bin/mcp-action-guard.mjs demo
```

```text
1) Dry-run preview : { action: 'soft-delete', target: 'draft.md' }
2) Execute         : succeeded replayed= false redacted= { path: 'draft.md', apiKey: '[REDACTED]' }
3) Retry (same key): succeeded replayed= true
4) Conflict check  : isError= true IDEMPOTENCY_CONFLICT
5) Rollback        : rolled_back restored= # Quarterly Notes
```

完整可运行示例见 [examples/mcp-file-agent.mjs](examples/mcp-file-agent.mjs)，Agent 使用指引见 [SKILL.md](SKILL.md)。

## 测试

```bash
npm test
```

## 许可

MIT © 2026 qiaoxun08
