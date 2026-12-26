# Meta + Subagent（在 nyatbot / xxb-ts 内）

> CyberGroupmate 同构编排：**Attention → Meta(CodeAct) → dispatch → Subagent(CodeAct) → callback**  
> 主机是 **xxb-ts**，不是 fork CGM。

> 2026-12-06：Meta 已成为唯一会话运行时。Legacy judge→gate→retriever→reply、Turn Actor 与 Heart 均已退役；命令分发和 bot 降噪在 Meta 入口完成，被动消息只保留物理节奏闸。

## Flags（默认全关，行为与改造前一致）

启用前必须通过实际服务用户的 OS 隔离检查，见 [执行隔离边界](./ISOLATION.md)。
实际运行状态以最近一次部署预检为准，不能由下方示例推断已经启用。
下面的历史开关示例不能替代隔离预检；缺失隔离时生成代码不会在宿主进程执行。

```bash
META_TICK_MS=5000
META_USAGE=judge
CODEACT_USAGE=reply
CODEACT_MAX_TURNS=6
CONTEXT_ENGINE_ENABLED=true
CODEACT_BANNED_WORDS=是吧,对吧,作为一个AI

DREAM_JOURNAL_ENABLED=true
DREAM_JOURNAL_DIR=./data/dream-journal
DREAM_JOURNAL_CRON=0 23 * * *,0 15 * * *   # UTC：北京 07:00 早 / 23:00 睡前；逗号多段
DREAM_JOURNAL_HOOK_SLEEP=true              # 作息起床/入睡边沿也试写（模型可 SKIP）
DREAM_JOURNAL_CHAT_ID=1234567890       # → -1001234567890 频道
DREAM_JOURNAL_DM=false
DREAM_JOURNAL_USAGE=reply
DREAM_JOURNAL_PUBLISH_CHANNEL=false    # 开时每个日记时段写完后把该段发到上面的频道
```

日记发到频道有两条不同的路，别混：`DREAM_JOURNAL_PUBLISH_CHANNEL` 是**确定性发布**——日记时段只要写出一段，就固定把这一段发到 `DREAM_JOURNAL_CHAT_ID` 的频道，不经模型临场决定（发送成功后会记一笔频道发帖账，让下面的自主发言门禁感知刚发过；但门禁不会否决日记本身）。`CHANNEL_CHAT_ENABLED` 则是**自主发言**——频道进入 unified tick 的世界状态，bot 自己决定要不要去说、说什么，与日记无关。只想让日记固定出现在频道，开前者即可。

日记：模型返回 `WRITE`/`SKIP`；一天可多段 append；不设条数上限。优先早上/睡前（cron 保底写 + sleep 边沿 Attention 提醒 Meta）。  
Meta 可用 `journal.tryWrite({slot})` / `journal.recent()`；`diary:*` Attention 禁止为此 dispatch。

## 频道当群聊（channel-as-chat）

日记频道不只是日记的出口。开 `CHANNEL_CHAT_ENABLED` 后，同一个频道（仍由 `DREAM_JOURNAL_CHAT_ID` 决定，不另配第二个 id）会作为一个特殊「群」进入 unified tick 的世界状态：bot 可以像在群里一样自己决定去频道说话，但它明确知道那是广播频道，不是群聊。

```bash
CHANNEL_CHAT_ENABLED=false          # 默认关；关时频道永不成为 tick 目标
CHANNEL_CHAT_DAILY_MAX=3            # 每日主动发帖上限（上海日界）
CHANNEL_CHAT_MIN_INTERVAL_SEC=14400 # 两次发帖最小间隔（默认 4h）
```

行为边界：

- 频道没有成员消息流入，群聊的资格判断（有人活动、冷场时长）对它不适用；目标资格只来自这组配置。上下文是它自己以前发过的帖，加上它自己的 mood / digest / 日记，不借任何群的聊天记录。
- 决策与生成仍走既有链路（unified tick 决策 → 人格化写手），写手收到的指令明确标注广播频道：内容必须独立成帖、不 @ 人、不回复某条消息、不用群聊口吻；模型仍可选择安静。
- 门禁独立且更严：宿主在发送前强制查每日上限与最小间隔（状态在 Redis 的 channel_chat 键组里，发送成功后才记账），另有主动发言协调、奖励门与沟壁闸照常生效。
- `chats.find` 的主人目录里频道以 chatKind=channel 单独列出，与群分开；频道里没有「回复」这回事，bot 不会去频道里接任何人的话。

重启：`npm run build && sudo systemctl restart xxb-ts`

## 历史：Heart 前置合并已退役

2026-12 起 Meta 是唯一会话运行时，Heart 批处理与旧等待路径已退役。当前群聊合批与
等待语义以 Meta Attention / pending-intent 为准；迁移边界见 [CUTOVER.md](./CUTOVER.md)。

## 数据流

1. Ingress 统一进入 Meta：
   - `/`、NL「签到/排行」→ **Meta command handler**（`src/meta/commands.ts`），不再回退 Legacy
   - NL 图鉴/心愿/游戏/追踪、猜数字进行中、DM relay/树洞/选群、consent → **Meta ingress intercept**（`src/meta/ingress-intercepts.ts`）
   - 非对话 bot → `src/bot/handlers/meta-bot-gate.ts` 零成本降噪
   - mute / 睡眠门 → 丢弃或入 sleep-queue；其余写入 Redis ctx
   - Attention 写入 Redis list `xxb:meta:attention`（ingress↔worker 可拆）
   - L0=直接/@/DM → 直通 Attention→Meta
   - 非 L0 旁观 → `src/meta/passive-gate.ts` 只做 busy/cooldown/engagement/refractory 物理节奏保护，再进 Meta timing；内容判断由 Meta Session/CodeAct 做
   - 媒体 `processMedia` 异步不堵 grammY
2. Worker 上 `startMetaLoop` 每 `META_TICK_MS` 从 Redis flush Attention + callbacks → `runMetaSession`。
3. Meta LLM 写 JS，调用 `dispatch.taskToGroup`；L0 未调度会 gap-fill 自动 dispatch。
4. Subagent CodeAct：完整人格层 + host API（含 `web.search`、`meta.request`）；`sendText` 写回 ctx/Qdrant；CJK 友好软截断。
5. 完成后 callback 进 Redis `xxb:meta:callbacks`。Subagent 也可 `meta.request({action})` 投 Attention `subagent_request:*`（如 `journal.write`），下一 tick Meta 硬处理或再编排。
6. 日记 cron 用**真实聊天记录**作证据；起床补回对 Meta 群重投 Attention。用户直说写日记 / Subagent 升级写日记 → Meta `journal.tryWrite`（可 force）。
7. Side effects：topic-watch、on_speak 捎话、DM affinity / 唤醒 poke。
8. **Timing gate**：Meta 在 Attention 前跑同一套 `runTimingGate`（L0/direct 短路；L1 可 wait/no_action；L2 旁观不进 Attention）。wait 到期经 `wait_resume` 再投 Attention；CodeAct `sendText` 写回 `recordBotReply` 续窗。
9. **CodeAct 耐久**：`xxb-codeact` BullMQ 队列 + 每 chat Redis busy 锁；全局 `CODEACT_CONCURRENCY`（默认 4）并行不同群。Attention/callback 用 Lua 原子 claim。

```bash
CODEACT_WEB_SEARCH_ENABLED=true   # Subagent web.search；复用 pipeline executeSearch
```

## 会话来源边界

Attention 在入队、出队和进入 Meta 会话时检查来源；Meta 按会话分别组装提示，
不把 QQ/TG、不同 QQ 账号、群聊或私聊的待办内容合成一个模型上下文。
QQ 内部 ID 必须能反查到当前账号，消息、发送者和引用也必须属于对应会话。
不合法或已撤回的引用副本会移除，合法的同会话正文和引用仍可使用。

回调与 Subagent 请求必须能核验原任务及其会话；仅有 callback.chatId 不足以证明来源。
无法核验的旧记录保留在 Redis 的 `xxb:meta:scope-held` 中，等待审查，不自动重放。
临时读取失败会保留输入等待重试，不允许退回到未验证的本地副本。
持久任务执行前也检查账号、目标用户与引用；摘要仍按同一 sourceChatId 读取，未知来源不公开。

全局唤醒只读取各会话的活跃度、冷场时间和任务编号等调度信息，不把聊天正文、
人名、主题、摘要或未说出口的想法放进跨会话提示。选定群或主人私聊后，正文再由
目标会话的上下文生成；同会话记忆和引用继续可用。缺少完整公开来源证明的原文
跨会话转发会被拒绝，兴趣评分不能代替分享许可。公开网页和 RSS 资讯仍可正常分享。
这些检查不改变 QQ 的短静默合并窗口或 Telegram 的原有调度节奏。

## Context Engine

`src/context-engine/`：按 `static|delta|ephemeral|volatile` 组装，并返回当前静态前缀边界。Manifest 的 `unchangedContextRatio` 只是本进程前后两次组装中未变化的字符占比，不是供应商缓存命中率。
Meta/CodeAct 将边界传入调用层；Claude 格式会在实际 system 的对应位置设置缓存断点。是否命中仍取决于实际供应商、模型、前缀长度和保留规则，见[缓存计量与验证](../prompt-cache.md)。

## 日记

`src/cron/dream-journal.ts` → `data/dream-journal/YYYY-MM-DD.md`（上海日历日）。  
与 `memory-dream`（遗忘）无关。

## 人设方向

`prompts/meta/background-dreaming.md` 注入 Meta/Subagent static 段。

## 记忆

不另起库：Subagent `memory.search` → 现有 Qdrant `searchMemory`；跨人召回沿用已落地的 person-centric / visibility flags。  
导出审计：`npx tsx scripts/migrate-xxb-memory-export.ts`

## 灰度建议

1. Meta 已是唯一运行时，不再有群灰度或旧管线回退。
2. 用 `META_PASSIVE_REFRACTORY_MS` / `META_QQ_PASSIVE_REFRACTORY_MS` 控制被动消息节奏。
3. 看 `logs/app.log`：`Meta attention ingested` / `Meta session start` / `CodeAct task`。
4. 需要静默时使用现有 mute/STOP/睡眠机制，不要把消息路由回已删除的 pipeline。

## 第一期明确不搬

turn-actor / timing-gate FSM / Heart 三件套、gacha、Mini App Admin —— 节奏由 Attention + Meta + post-task 语义承担。
