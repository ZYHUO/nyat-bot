// ────────────────────────────────────────
// env schema · core 段
// ────────────────────────────────────────
// Core v2 Phase 0（Belief View + 黑板 ACL + L2 permission gate）+ 小模型增强
//
// 2026-09-21 从 src/env.ts 拆出（scripts/split-env-schema.py）。**纯机械搬迁**：
// 目录名是 env-sections/ 而不是 env/sections/——src/env.ts 是文件，同名目录会让
// 相对导入解析错位置。
// 成员名、zod 校验、默认值、注释逐字未改。src/env.ts 用 spread 把它们合回去，
// 所以 Env 的推断类型逐键不变——tests/unit/env/schema-keys.test.ts 钉住这一点。
//
// 加这一段的旗标：直接在这里加，记得配一句"为什么默认这个值"的注释。
// 默认 ON 的旗标会被 tests/unit/env/no-dead-switches.test.ts 要求有读者。
// Core v2 主循环及其私有 CORE_BELIEF_VIEW / CORE_PERMISSION_GATE /
// CORE_BLACKBOARD_OBSERVATIONS / CORE_V2 开关已退役；belief/drives/skills
// 等共享模块继续由现有生产入口使用，不要再加回 loop 专用开关。
// ────────────────────────────────────────

import { z } from 'zod';
import { booleanFromEnv } from './_shared.js';

export const coreSection = {
  // ── Core 黑板 ──
  // cognitive-workspace 与 Agency intent adapter 仍读取黑板，保留存储总闸。
  CORE_BLACKBOARD_ENABLED: booleanFromEnv.default(false),
  // Host-owned Agency rollout mode. The default keeps Agency runs observable
  // without allowing them to dispatch adapters or create external side effects.
  AGENCY_RUNTIME_MODE: z.enum(['shadow', 'advisory', 'canary', 'authority']).default('shadow'),
  AGENCY_CANARY_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  AGENCY_MAX_LLM_CALLS: z.coerce.number().int().min(0).max(100).default(2),
  AGENCY_MAX_TOOL_CALLS: z.coerce.number().int().min(0).max(100).default(8),
  AGENCY_FAIL_CLOSED: booleanFromEnv.default(true),
  // Explicit authority-only CodeAct queue binding. Shadow/advisory/canary keep
  // the legacy host path; authority rejects instead of silently bypassing it.
  AGENCY_CODEACT_TRANSPORT_ENABLED: booleanFromEnv.default(false),
  // Explicit authority-only Reply text binding. Authority failures never fall
  // back to legacy sender.sendDirect; keep the rollout opt-in.
  AGENCY_REPLY_TRANSPORT_ENABLED: booleanFromEnv.default(false),
  // Explicit authority-only wait/timing binding. Authority failures never
  // fall back to direct transitionToWait; keep the rollout opt-in.
  AGENCY_WAIT_TRANSPORT_ENABLED: booleanFromEnv.default(false),
  // Durable perception/event log. Disable only for emergency rollback; callers
  // remain fail-soft when the migration is not present yet.
  COGNITIVE_EVENTS_ENABLED: booleanFromEnv.default(true),
  COGNITIVE_OUTBOX_ENABLED: booleanFromEnv.default(true),
  // Event-sourced NyatOS kernel shadow. It records one trigger/frame/action
  // chain but does not replace the legacy sender until a canary opts in.
  COGNITIVE_KERNEL_ENABLED: booleanFromEnv.default(false),
  // Kernel shadow graylist. Empty = all chats once the flag is on; set a few
  // internal chatIds so the first rollout stays measurable and bounded.
  COGNITIVE_KERNEL_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Close kernel actions whose dispatch budget expired after a crash. It only
  // writes terminal `interrupted` outcomes; it never re-sends a message.
  COGNITIVE_KERNEL_RECOVERY_ENABLED: booleanFromEnv.default(false),
  // Assemble the scoped cognitive workspace for legacy reply/Heart/Meta paths.
  // Keep it opt-in until latency and prompt-budget measurements are available.
  COGNITIVE_WORKSPACE_V2_ENABLED: booleanFromEnv.default(false),
  // Deterministic fast/deep/background routing telemetry. It is shadow-only
  // until a later rollout explicitly consumes the decision for behavior.
  COGNITIVE_ROUTING_ENABLED: booleanFromEnv.default(false),
  // Optional behavior rollout: deep Reply routes and signal-bearing background
  // ticks may opt into the scoped workspace. Empty chat list means all chats;
  // keep disabled by default.
  COGNITIVE_ROUTING_BEHAVIOR_ENABLED: booleanFromEnv.default(false),
  COGNITIVE_ROUTING_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Metadata-only group interaction expectations and host-observed social
  // prediction error. It never changes reply selection; keep rollout opt-in.
  SOCIAL_PREDICTION_ENABLED: booleanFromEnv.default(false),
  // Phase 1 SocialAct shadow: records the legacy judge's action contract only.
  // It never sends, changes reply selection, or stores message text. Empty chat
  // list means all chats once explicitly enabled.
  SOCIAL_ACT_SHADOW_ENABLED: booleanFromEnv.default(false),
  SOCIAL_ACT_SHADOW_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Unified cognitive receipts (AGI capability 1). Shadow-writes terminal
  // action/delivery/silence receipts keyed by one root correlation. Default OFF;
  // empty chat list = all chats once explicitly enabled.
  COGNITIVE_RECEIPTS_ENABLED: booleanFromEnv.default(false),
  COGNITIVE_RECEIPTS_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Evidence-gated behavior evolution (AGI capability 2). Model proposals are
  // recorded only; publishing still needs host receipts, held-out replay and a
  // healthy canary. Default OFF.
  BEHAVIOR_EVOLUTION_ENABLED: booleanFromEnv.default(false),
  BEHAVIOR_EVOLUTION_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Conversation Field + SocialAct dual-core reply router (AGI capability 3).
  // Default OFF; empty chat list = all chats once explicitly enabled.
  SOCIAL_DUAL_CORE_ENABLED: booleanFromEnv.default(false),
  SOCIAL_DUAL_CORE_CHAT_IDS: z
    .string()
    .default('')
    .transform((s) => {
      const t = s.trim();
      if (!t) return [] as number[];
      return t
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isSafeInteger(n) && n !== 0);
    }),
  // Event-backed mission/process continuity. It only emits durable wake and
  // checkpoint records; tools and Telegram side effects still need a separate
  // host-owned adapter/authority decision.
  COGNITIVE_CONTINUITY_ENABLED: booleanFromEnv.default(false),
  COGNITIVE_CONTINUITY_INTERVAL_SEC: z.coerce.number().int().min(15).default(60),
  // Host-side process wake execution. It only projects recent metadata and
  // checkpoints durable wakes; it does not grant authority or call an LLM.
  COGNITIVE_PROCESS_RUNTIME_ENABLED: booleanFromEnv.default(false),
  // Record what Telegram reports about a chat (title/type/username/description)
  // as host-observable world facts. This is the missing producer for
  // `world_change`: the projector already consumed that event type, but nothing
  // emitted it, so the World entity table stayed empty. Facts only, no inference.
  WORLD_FACTS_ENABLED: booleanFromEnv.default(false),
  // Phase 2 双写：旧表写入后同步 belief（读投影）。默认开（best-effort，
  // 失败只打日志不拦路）。关掉则 core_beliefs 停更，读侧照常。
  CORE_DUAL_WRITE: booleanFromEnv.default(true),
  BELIEF_TTL_DEFAULT_SEC: z.coerce.number().int().default(7776000),
  // Phase 6：drive satiation 半衰期（秒，默认 6h，与 norms TTL 同量级）。
  // halflifeSec() 经 env() 读这里（Phase 6 前直读 process.env，已收敛）。
  CORE_DRIVE_SATIATION_HALFLIFE_SEC: z.coerce.number().int().positive().default(21600),
  // 谄媚审计: 每周抽 200 条回复按五维打分,纯离线。
  SYCOPHANCY_AUDIT_ENABLED: booleanFromEnv.default(false),
  // ── AGI Level 6 Phase 15: 小模型增强 ────────────────────────────────
  // best-of-N 采样基数(按难度翻倍)。verifier 用 judge usage 打分选最优。
  BEST_OF_N_BASE: z.coerce.number().int().min(1).default(1),
  MEMORY_STALE_AFTER_DAYS: z.coerce.number().int().min(7).default(90),
};
