# Nyatbot Meta+Subagent 切流清单

## 现状（2026-12-06）

- Meta 已是唯一会话运行时；Legacy judge→gate→retriever→reply、Turn Actor 与 Heart 已删除。
- 命令分发在 `src/meta/commands.ts`，bot 降噪在 `src/bot/handlers/meta-bot-gate.ts`。
- 被动消息物理节奏闸在 `src/meta/passive-gate.ts`，内容判断交给 Meta Session/CodeAct。
- 文档：`docs/meta-subagent/README.md`

## 上线检查

1. `CODEACT_ISOLATION_ENABLED=true`，启动预检通过，`META_ACTIVATED_AT_SEC` 为固定正数。
2. `npm run typecheck && npm run lint && npm test && npm run build`。
3. 重启服务后查日志：`Meta attention ingested` / `Meta session start` / `CodeAct task start` / `CodeAct task done`。
4. 验证 `/checkin`、`/cards`、NL「帮我签到」、非对话 bot 降噪、被动群消息不会绕过 Timing/Attention。

## 回滚

- 不再存在旧管线回退。若 Meta 或 CodeAct 不可用，修复隔离/worker/Redis；不要恢复已删除的 pipeline。
- 日记可单独关 `DREAM_JOURNAL_ENABLED=false`。
