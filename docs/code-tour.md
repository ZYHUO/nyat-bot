# Code tour — 六步看懂一条消息怎么走

仓库有 16 万行 TypeScript。新人第一个问题不是“这代码怎么样”，而是**“我该从哪读起”**。
这份给你一条线：按顺序读六个文件，读完你就知道 NyatBot 和其他群聊 bot 的分歧在哪。

每一步都标了**它回答的问题**和**读的时候重点看什么**。六步走完大约一小时。

---

## 0. 先跑起来看行为（五分钟，不要读代码）

```bash
npm run demo
```

不需要 bot token、不需要 API key。它把一个写好的群聊剧本喂给仓库里的真代码，
你能看到分层判定、爆发信封拦下一次“未发送”、回复分 3 句发出去、句间打字间隔。
跑完再读代码，你就知道每段机制对应哪个可观察行为。

---

## 1. `src/bot/handlers/message.ts` — 一条消息的入口

**回答的问题**：消息进来之后，先经过什么、后经过什么？

当前只有 Meta 一条生产路径。`ingestChatUpdate` 先做去重、限流、身份与耐久事件记录，然后：

```
ingest → command/bot gate → sleep/mute → passive pacing → Attention → Meta Session → CodeAct
```

**重点看**：
- 哪些分支提前 `return`，以及它们写下的上下文/记忆/遥测是否完整
- 命令为什么在 Attention 之前处理
- 非对话 bot 为什么在零成本层就被静音

---

## 2. `src/meta/commands.ts` — 命令和事务性请求

**回答的问题**：签到、图鉴、游戏为什么不需要先问模型“要不要回”？

`tryMetaCommand` 处理精确 slash 命令和 NL「签到/排行」；`dispatchCommand` 负责具体功能。
签到/排行榜由 `generateReply` 注入权威数据后直接发送，不再经过 Legacy judge/gate/retriever。

**重点看**：
- `parseOwnSlashCommand` 如何避免抢其他 bot 的命令
- DM 与群聊的权限差异
- 为什么未知命令消费后静默，而不是掉进聊天路径

---

## 3. `src/meta/passive-gate.ts` — 旁观消息的物理节奏闸

**回答的问题**：bot 凭什么不在群里每句话都接？

这里只做 busy、cooldown、engagement、refractory 等**物理保护**，不做内容判断。
通过后消息进入 Timing/Attention，真正“值不值得回”由 Meta Session 和 CodeAct 决定。

**重点看**：
- 为什么 direct/L0 不走这道闸
- 为什么并行被动消息只允许一条先进入
- engagement 硬阈与 bot 独角戏保护为什么不能直接删

---

## 4. `src/meta/session.ts` — Attention 如何变成任务

**回答的问题**：一堆候选消息，最后为什么只派一个任务？

`runMetaSession` 先对 L0 做确定性 autoDispatch，再让 Meta LLM 编排剩余 Attention/Callbacks。
CodeAct 通过 host API 发送文字、贴纸、反应或发起 Subagent。

**重点看**：
- L0 自动派发与 Meta LLM 补派的边界
- dispatch gate 如何保留 wait/defer 语义
- callback、diary、mission 如何回到同一张 Attention 桌面上

---

## 5. `src/pipeline/context/manager.ts` — 模型拿什么当上下文

**回答的问题**：模型看到的“群聊上下文”到底是什么形状？

`getRecent()`、四路检索与 `slimContextForAI()` 共同决定模型对“现在群里在聊什么”的认知边界。

**重点看**：
- `slimContextForAI` 为什么存在（prompt 长度 = 延迟 = 钱）
- context 里哪些是**事实**、哪些是**判词**（前者能信，后者只是模型的自我叙述）

---

## 6. `src/ai/labels.ts` — 模型是怎么被选中的

**回答的问题**：为什么同一次对话里，判断和回复可能用不同模型？

`USAGE_PROFILES` 给每种用途各配一条链，`smart-group.ts` 从健康/延迟池子里自动选，带熔断、对冲请求、跨域名兜底。

**重点看**：
- `requiresDeterministic` 为什么排除 `temperature` 被锁死的 label
- 跨账号兜底为什么判据是 **URL host** 而不是 endpoint+key

---

## 想改某个行为，该读哪里

| 我想改… | 读这里 |
|---|---|
| 它话太多 / 太少 | `src/meta/passive-gate.ts` + `src/meta/session.ts` |
| 它老是重复同一句 | `src/meta/answered.ts` |
| 它答非所问 | `src/meta/session.ts` 的上下文段 + `src/pipeline/context/manager.ts` |
| 它说话不像人 | `src/pipeline/reply/segmenter.ts` |
| 加一个新模型 | `docs/skills.md` 之外的 provider 部分——先讨论，池子有发送预算和顺序 |
| 加一个新工具给 bot | `docs/skills.md` |
| 某个 flag 到底管什么 | `docs/flag-census.md` |

---

## 三条不成文规矩

1. **文档说它会跑，它就得会跑。** 这个仓库做过一整轮审计，起因是七件“宣传了但没实现”的事。
2. **量了再改。** `npm run measure:voice` 给你回复率、重复率等观测；没有数字的行为改动不要提。
3. **宿主持有身体状态，模型只能读。** 想加一条“不许怎样”的规则时，先问它是 host 侧的一个数，还是写进模型判断里的一句 prompt。
