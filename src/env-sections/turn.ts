// ────────────────────────────────────────
// env schema · turn 段
// ────────────────────────────────────────
// Turn Actor 已退役；本段保留仍被 Meta timing/reply 复用的节流与规划参数。
//
// 2026-09-21 从 src/env.ts 拆出（scripts/split-env-schema.py）。**纯机械搬迁**：
// 目录名是 env-sections/ 而不是 env/sections/——src/env.ts 是文件，同名目录会让
// 相对导入解析错位置。
// 成员名、zod 校验、默认值、注释逐字未改。src/env.ts 用 spread 把它们合回去，
// 所以 Env 的推断类型逐键不变——tests/unit/env/schema-keys.test.ts 钉住这一点。
//
// 加这一段的旗标：直接在这里加，记得配一句"为什么默认这个值"的注释。
// 默认 ON 的旗标会被 tests/unit/env/no-dead-switches.test.ts 要求有读者。
// ────────────────────────────────────────

import { z } from 'zod';
import { booleanFromEnv } from './_shared.js';

export const turnSection = {
  // Turn Actor 已退役：Meta 是唯一会话运行时，不再提供 actor 总开关或灰度名单。
  // （TURN_ABORT_ENABLED / TURN_INTERRUPT_MAX_CONSECUTIVE 2026-12-25 退役：
  //   Turn Actor 及其 abort-registry 已删除；Meta 自有在飞任务治理。）
  // ── Agentic planner（MaiBot 1.0.0 Maisaka 多轮 plan→act 借鉴）──
  // 开了之后 planned 路径用 generateText({tools,maxSteps}) 原生工具循环,
  // 工具结果回写 LLM 历史,可自适应换工具/重查;失败自动回退旧 JSON 计划。
  PLANNER_AGENTIC_ENABLED: booleanFromEnv.default(false),
  // 循环步数上限（MaiBot MAX_INTERNAL_ROUNDS=10,工具场景 4 够用）。
  PLANNER_MAX_STEPS: z.coerce.number().int().positive().default(4),
  // SEND_IMAGE 工具(把上下文里的图转发出去,唯一有出站副作用的 agent 工具)。
  SEND_IMAGE_TOOL_ENABLED: booleanFromEnv.default(false),
  // ── 中期记忆(MaiBot 1.0.0 借鉴):ctx 滚出窗口前压缩成可引用摘要 ──
  MTM_ENABLED: booleanFromEnv.default(false),
  // 每轮压缩的最老消息条数
  MTM_CHUNK: z.coerce.number().int().positive().default(150),
  // 摘要 FIFO 上限(超出丢最老的)
  MTM_MAX_SUMMARIES: z.coerce.number().int().positive().default(10),
  // 压缩输入字符上限(防超长撑爆 summarize 模型)
  MTM_INPUT_MAX_CHARS: z.coerce.number().int().positive().default(16000),
  // G2: 统一动作空间 planner（reply/react/sticker/silent/wait）。
  TURN_ACTION_PLANNER_ENABLED: booleanFromEnv.default(false),
  // （TURN_SELF_FOLLOWUP_ENABLED / TURN_SELF_FOLLOWUP_MAX 2026-12-25 退役：
  //   Turn Actor 的 self-continue.ts 已删除。）
  // G9: per-chat focus/能量标量（调制判断门槛、防抖、打字节奏）。
  TURN_FOCUS_ENABLED: booleanFromEnv.default(false),
  // G11: idle/proactive cron 经 turn actor 走完整人格管线。
  TURN_PROACTIVE_ENABLED: booleanFromEnv.default(false),
  // Heart 已退役：被动消息只保留物理节奏闸，内容判断交给 Meta Session/CodeAct。
  // （TURN_UNIFIED_DECISION_ENABLED 2026-09-21 删除：全仓库（src/scripts/packages/tests，含 .sh）无一处读取。注释说"留着防 .env 报错"，但 zod 对未知键是剥离不是报错，那个理由不成立）
  // gate no_action 冷却语义改向：冷却期内延后调度（MaiBot 拖时间），而非放行。
  TURN_GATE_DEFER_COOLDOWN: booleanFromEnv.default(false),
  // G13: 发送前反重复守卫（与自己最近消息相似度 > 阈值时带约束重生成一次）。
  ANTI_REPEAT_ENABLED: booleanFromEnv.default(false),
  ANTI_REPEAT_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
  // per-person WAIT 抑制:wait 只抑制触发者集合(waitTriggerUids)的后续,别人
  // 照常进多锚点 judge。心流 wait 本意就是"等TA说完",抑制整群是过度抑制。
  // 同回合多人触发 wait → 都进集合,都被抑制(L1)。
  TURN_WAIT_PER_PERSON: booleanFromEnv.default(false),
};
