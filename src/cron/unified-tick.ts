// ────────────────────────────────────────
// Unified Tick — 统一唤醒循环 (AGI Level 5 P5-A)
//
// 旧世界：idle / proactive-scan / proactive-thinker / self-play / goal-check
// 五个 cron 各自拉数据、各自 LLM 判断、互相用 proactive-coordinator 锁防打架。
// 新世界：一次 tick 组装「世界状态包」→ 一次 LLM 决定这一个 tick 干什么
// → 映射到既有的执行器（执行保留，决策合并）。
//
// 好处：N 次决策 LLM → 1 次；行为互斥天然成立（一个 tick 只干一件事）；
// 人格一致——同一个决策点出来的行为风格统一。
// ────────────────────────────────────────

import { getRedis } from '../db/redis.js';
import { getRecent } from '../pipeline/context/manager.js';
import { callWithFallback } from '../ai/fallback.js';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { isAsleep } from '../tracking/sleep.js';
import { isWithinActiveHours } from './active-hours.js';
import { classifyCognitiveRoute, shouldApplyCognitiveRoute, type CognitiveRoutingDecision } from '../agent/cognitive-routing.js';
import { getLatestTelegramMessageEventId } from '../agent/cognitive-events.js';
import { checkProactiveActivation } from './activation-policy.js';
import { prepareBackgroundTask } from '../agent/background-publication.js';
import { commitChannelPost, evaluateChannelGate, holdChannelAccounting, readChannelPosture, releaseChannelPost, reserveChannelPost, resolveConfiguredDestination, type ChannelReservation } from './channel-chat.js';
import { deliveryFailureStatus } from '../shared/delivery-result.js';

// The global planner can choose a different destination, so it cannot receive
// DM or sensitive-group content. Those chats keep their own scoped Meta context.
function isGlobalPlanningChat(chatId: number | null | undefined): boolean {
  return typeof chatId === 'number' && Number.isSafeInteger(chatId) && chatId < 0
    && !(env().MEMORY_SENSITIVE_CHAT_IDS ?? []).includes(chatId);
}

// Phase 3：TickAction → CandidateAction（suppressor 打分形状）。quiet 无映射。
function toCandidate(a: TickAction): import('../core/drives/score.js').CandidateAction | null {
  switch (a.type) {
    case 'care_master':
      return { type: 'care_master' };
    case 'group_speak':
      return { type: 'group_speak', chatId: a.chatId, ...(a.about === undefined ? {} : { about: a.about }) };
    case 'remember_user':
      return { type: 'remember_user', chatId: a.chatId };
    case 'self_play':
      return { type: 'self_play' };
    case 'check_goal':
      return { type: 'check_goal', goalId: a.goalId };
    case 'share':
      return { type: 'share', fromChatId: a.fromChatId, toChatId: a.toChatId };
    // 在场但静默的参与：不对外发声，所以没有"文本"要传，也没有 suppress 的社交分量
    case 'note_impulse':
      return { type: 'note_impulse', chatId: a.chatId, about: a.about };
    case 'remember_thread':
      return { type: 'remember_thread', chatId: a.chatId, about: a.about };
    case 'quiet':
      return null;
  }
}

// ── 动作类型 ──────────────────────────────

export type TickAction =
  | { type: 'care_master'; text: string }
  | { type: 'group_speak'; chatId: number; /** 它自己没说出口的念头，供 LLM 参考 */ about?: string }
  | { type: 'remember_user'; chatId: number; name: string; absentDays: number }
  | { type: 'self_play'; idea: string; plan: string[] }
  | { type: 'check_goal'; goalId: number }
  | { type: 'share'; fromChatId: number; messageId: number; toChatId: number }
  // 在场但静默的参与（不对外发声）。给主体一件"有人时也能做的事"，
  // 否则它的自主性永远只能寄生在无人时。
  | { type: 'note_impulse'; chatId: number; about: string }
  | { type: 'remember_thread'; chatId: number; about: string }
  | { type: 'quiet'; reason: string };

export interface TickVerdict {
  action: TickAction;
  reason: string;
}

// ── 世界状态包 ────────────────────────────

export interface WorldState {
  hourBeijing: number;
  masterSilentSec: number | null; // null = MASTER_UID 未配
  masterLastText: string;
  /** kind='channel' 的条目是日记广播频道（channel-as-chat）：没有成员消息，
   *  silentSec 指距上次发帖，lastTexts 恒空。缺省即普通群。 */
  groups: { chatId: number; silentSec: number; lastTexts: string; botSilentSec?: number; kind?: 'group' | 'channel' }[];
  /** Legacy input only. Unverified original messages are never global share candidates. */
  shareCandidates?: { fromChatId: number; messageId: number; text: string; score: number }[];
  /** 3+ 天没出现的熟面孔(交互≥5 次)——"想起某人"的数据源。 */
  absentUsers: { chatId: number; uid: number; name: string; absentDays: number }[];
  dueGoals: { id: number; topic: string; lastFinding: string | null }[];
  /** 到期待偿还的认知债务（CSR）——模型自己决定要不要借某个动作自然偿还。 */
  dueDebts?: { id: number; kind: string; chatId: number; statement: string }[];
  rssNewCount: number;
  /** RSS 最新条目标题（谈资内容本身，不只是计数——bot 得知道「有什么」才能拿来当话题）。 */
  rssTopTitles?: string[];
  /** 当前天气一句话（环境感知，WEATHER_ENABLED 时注入）。 */
  weather?: string | null;
  /** 生活状态切换的新鲜感（「刚放学」「刚睡醒」——真人冒泡的天然由头）。 */
  lifeTransition?: string | null;
  /** 当时没接的话头 / 新人进群（冲 bot 来但 heart pass 的，或刚进群的）——想起来可以自然捡回/欢迎。 */
  missed?: { chatId: number; name: string; text: string; ageMin: number; kind?: 'message' | 'join' }[];
  selfPlayCooldownLeftSec: number;
  lastCareAgoSec: number;
  /** 各活跃群当前在聊的话题（topic-registry）——给 tick 可跟进的「料」（2026-08-19 自主性修复）。 */
  topics?: { chatId: number; label: string }[];
  /** 最近几条 session digest（bot 自己的连续叙事：刚做过什么/还在等什么）。 */
  recentDigests?: string[];
  /** Opt-in scoped workspace blocks shared with reply/Heart/Meta. */
  cognitiveWorkspaces?: { chatId: number; text: string }[];
  /** Background route decision; metadata only, never an authority grant. */
  cognitiveRoute?: CognitiveRoutingDecision;
}

const LAST_CARE_KEY = 'xxb:proactive:last_care:';
const LAST_POKE_PREFIX = 'xxb:last_poke:';
const SELFPLAY_LAST_KEY = 'xxb:selfplay:last';
const REMEMBER_USER_KEY = 'xxb:proactive:remember:'; // + chatId:uid

/** care_master 硬门槛：与 TICK_SYSTEM「沉默 <4h 通常不该选」对齐，LLM 软约束不够。 */
const CARE_MASTER_MIN_SILENT_SEC = 4 * 3600;
/** 两次主动关心最少间隔，防「刚关心完又关心」刷屏。 */
const CARE_MASTER_MIN_INTERVAL_SEC = 4 * 3600;
/** group_speak 硬门槛：与 prompt「冷场 >20min 可冒泡」对齐；有料分享也走这道底线，防压着活人聊天。 */
const GROUP_SPEAK_MIN_SILENT_SEC = 20 * 60;
/** 同一群两次主动冒泡最少间隔（读 LAST_POKE，此前只写不读）。 */
const GROUP_POKE_MIN_INTERVAL_SEC = 2 * 3600;
/** remember_user 同一人冷却。 */
const REMEMBER_USER_COOLDOWN_SEC = 7 * 86400;
/** care_master 禁止推销自玩产物（4h 间隔挡频率，挡不住「头像喜欢吗」内容）。 */
const CARE_PEDDLE_RE =
  /喜欢吗|要不要再|再画一个|头像工具|发给你看|Q\s*版猫猫|放沙盒|生成工具/;

function isPlausibleDisplayName(name: string): boolean {
  const n = name.trim();
  if (n.length < 1 || n.length > 32) return false;
  if (/^[\d\s._-]+$/.test(n)) return false;
  if (/negative:|repair_loop|ignored|unknown|null|undefined/i.test(n)) return false;
  if (/[{}\[\]<>]/.test(n) || n.includes(':')) return false;
  return true;
}

function hourBeijing(): number {
  return parseInt(
    new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }),
    10,
  );
}

async function discoverGroups(): Promise<number[]> {
  const redis = getRedis();
  const raw = await redis.zrevrange('xxb:active_groups', 0, -1);
  return raw.map(Number).filter((n) => !Number.isNaN(n) && n < 0);
}

/** 组装世界状态。任何单个数据源失败降级为默认值，不炸整个 tick。 */
export async function buildWorldState(): Promise<WorldState> {
  const e = env();
  const redis = getRedis();
  const now = Math.floor(Date.now() / 1000);

  // 主人 DM
  let masterSilentSec: number | null = null;
  const masterLastText = '(私聊正文仅在原会话内使用)';
  if (e.MASTER_UID > 0) {
    try {
      const recent = await getRecent(e.MASTER_UID, 6);
      if (recent.length && (await checkProactiveActivation(e.MASTER_UID, { recentMessages: recent, nowSec: now })).allowed) {
        masterSilentSec = now - (recent[recent.length - 1]!.timestamp ?? now);
      }
    } catch { /* keep defaults */ }
  }

  // 群（最多 5 个，取最近活跃的）
  const groups: WorldState['groups'] = [];
  const configuredDestination = await resolveConfiguredDestination();
  const configuredDestinationId = configuredDestination?.id ?? null;
  const verifiedChannelId = configuredDestination?.kind === 'channel' && env().CHANNEL_CHAT_ENABLED === true
    ? configuredDestination.id
    : null;
  try {
    const chatIds = await discoverGroups();
    for (const chatId of chatIds) {
      if (groups.length >= 5) break;
      if (configuredDestinationId !== null && configuredDestination?.kind !== 'group' && chatId === configuredDestinationId) continue;
      if (!isGlobalPlanningChat(chatId)) continue;
      try {
        const recent = await getRecent(chatId, 6);
        if (!recent.length) continue;
        if (!(await checkProactiveActivation(chatId, { recentMessages: recent, nowSec: now })).allowed) continue;
        const silentSec = now - (recent[recent.length - 1]!.timestamp ?? now);
        // 我自己多久没在这个群开口——和"群多久没人说话"是两件事。
        // "自主只在无人时启动"的根源就是把前者错当成后者；
        // 一个人不会因为房间安静才说话，他是因为自己有话、且没在连续念叨。
        const own = recent.filter((m) => m.role === 'assistant');
        const botSilentSec = own.length > 0 ? now - (own[own.length - 1]!.timestamp ?? now) : Number.POSITIVE_INFINITY;
        const lastTexts = recent
          .slice(-3)
          .map((m) => `${m.role === 'assistant' ? '[bot]' : (m.fullName || m.username || '?')}: ${(m.textContent ?? '').slice(0, 50)}`)
          .join(' / ');
        groups.push({ chatId, silentSec, lastTexts, botSilentSec });
      } catch { /* skip chat */ }
    }
    groups.sort((a, b) => a.silentSec - b.silentSec);
  } catch { /* keep empty */ }

  // 频道当群聊（channel-as-chat）：日记频道没有成员消息流入，上面那套
  // getRecent + activation 资格判断对它无意义——它的目标资格来自主人配置
  // （CHANNEL_CHAT_ENABLED + DREAM_JOURNAL_CHAT_ID），不是恢复出来的历史。
  // 条目刻意排在群之后：频道是「实在没别的事时可以去发一条」的地方，
  // 不是又一个群。上下文只靠它自己以前发过的帖（发送时 addAssistant 落 ctx），
  // 证据面是它自己的 mood/digest/日记，不借任何群的聊天记录。
  try {
    if (verifiedChannelId !== null && isGlobalPlanningChat(verifiedChannelId)) {
      const posture = await readChannelPosture(now);
      const silentSec = posture.lastPostAtSec !== null ? now - posture.lastPostAtSec : Number.POSITIVE_INFINITY;
      groups.push({ chatId: verifiedChannelId, silentSec, lastTexts: '', botSilentSec: silentSec, kind: 'channel' });
    }
  } catch { /* 频道条目失败不影响群目标 */ }

  // 到期 goals（常驻——goal 追踪是核心能力）
  let dueGoals: WorldState['dueGoals'] = [];
  try {
    const { listDueGoals } = await import('../agent/goals.js');
    dueGoals = listDueGoals(now)
      .filter((g) => !e.PROACTIVE_ACTIVATED_AT_SEC || g.created_at > e.PROACTIVE_ACTIVATED_AT_SEC)
      .map((g) => ({ id: g.id,
        topic: isGlobalPlanningChat(g.chat_id) ? g.topic : '(私密或来源不明的目标，仅在原会话处理)',
        lastFinding: isGlobalPlanningChat(g.chat_id) ? g.last_finding : null }));
  } catch { /* keep empty */ }

  // 到期认知债务（CSR Phase B）——只暴露 chat-level obligations；task 私有债务
  // 留给对应任务恢复路径，避免统一 tick 把别的任务状态带进群聊决策。
  let dueDebts: WorldState['dueDebts'] = [];
  try {
    const { listDueDebtsScoped } = await import('../agent/cognitive-debts.js');
    const byId = new Map<number, NonNullable<WorldState['dueDebts']>[number]>();
    for (const group of groups.slice(0, 5)) {
      for (const debt of listDueDebtsScoped({ visibility: 'chat', chatId: group.chatId }, 5)) {
        byId.set(debt.id, { id: debt.id, kind: debt.kind, chatId: debt.chatId, statement: debt.statement });
      }
    }
    dueDebts = [...byId.values()]
      .sort((a, b) => a.id - b.id)
      .slice(0, 5);
  } catch { /* keep empty */ }

  // The unified tick is itself a background worker. Keep its route decision
  // deterministic and metadata-only; the rollout gate below is the only
  // place where it may widen the bounded workspace read.
  let cognitiveRoute: CognitiveRoutingDecision | undefined;
  if (e.COGNITIVE_ROUTING_ENABLED || e.COGNITIVE_ROUTING_BEHAVIOR_ENABLED) {
    cognitiveRoute = classifyCognitiveRoute({
      action: 'IGNORE',
      background: true,
      explicitGoal: dueGoals.length > 0,
      openDebtCount: dueDebts.length,
      contextTokens: groups.reduce((total, group) => total + group.lastTexts.length, 0),
    });
  }

  // Unified tick is the last legacy path to receive the common workspace. It is
  // deliberately opt-in and bounded: the default tick remains its cheap world
  // state scan until latency/token measurements justify widening the rollout.
  let cognitiveWorkspaces: NonNullable<WorldState['cognitiveWorkspaces']> = [];
  const routeWorkspaceEnabled = cognitiveRoute?.route === 'background'
    && cognitiveRoute.signals.length > 0
    && e.COGNITIVE_ROUTING_BEHAVIOR_ENABLED === true;
  const useCognitiveWorkspace = e.COGNITIVE_WORKSPACE_V2_ENABLED
    || (routeWorkspaceEnabled && groups.some((group) => shouldApplyCognitiveRoute(cognitiveRoute!, {
      enabled: e.COGNITIVE_ROUTING_BEHAVIOR_ENABLED === true,
      chatIds: e.COGNITIVE_ROUTING_CHAT_IDS,
    }, group.chatId)));
  if (useCognitiveWorkspace && groups.length) {
    try {
      const { buildCognitiveWorkspace, renderCognitiveWorkspace } = await import('../agent/cognitive-workspace.js');
      const eligibleGroups = e.COGNITIVE_WORKSPACE_V2_ENABLED
        ? groups.slice(0, 5)
        : groups
          .filter((group) => shouldApplyCognitiveRoute(cognitiveRoute!, {
            enabled: e.COGNITIVE_ROUTING_BEHAVIOR_ENABLED === true,
            chatIds: e.COGNITIVE_ROUTING_CHAT_IDS,
          }, group.chatId))
          .slice(0, 5);
      const blocks = await Promise.all(eligibleGroups.map(async (group) => {
        try {
          const cognitiveAnchorEventId = getLatestTelegramMessageEventId(group.chatId);
          const snapshot = await buildCognitiveWorkspace({
            chatId: group.chatId,
            queryText: group.lastTexts.slice(0, 800),
            ...(cognitiveAnchorEventId ? { asOfEventId: cognitiveAnchorEventId } : {}),
          });
          const text = renderCognitiveWorkspace(snapshot, 1800);
          return text ? { chatId: group.chatId, text } : null;
        } catch (err) {
          logger.debug({ err, chatId: group.chatId }, 'unified tick cognitive workspace failed (non-critical)');
          return null;
        }
      }));
      cognitiveWorkspaces = blocks.filter((block): block is { chatId: number; text: string } => Boolean(block));
    } catch (err) {
      logger.debug({ err }, 'unified tick cognitive workspace import failed (non-critical)');
    }
  }

  // RSS fuel（所有群的 fuel 总量，粗粒度即可；另取最新几条标题当真实话题料）
  let rssNewCount = 0;
  const rssTopTitles: string[] = [];
  if (e.RSS_MONITOR_ENABLED) {
    try {
      const keys = await redis.keys('xxb:rss:fuel:*');
      for (const k of keys.slice(0, 5)) {
        rssNewCount += await redis.llen(k);
      }
      for (const k of keys.slice(0, 3)) {
        const items = await redis.lrange(k, 0, 1);
        for (const raw of items) {
          try {
            const it = JSON.parse(raw) as { title?: string; source?: string };
            if (it.title) {
              rssTopTitles.push(`${it.source ? `[${it.source}] ` : ''}${it.title}`.slice(0, 80));
            }
          } catch { /* skip malformed */ }
        }
        if (rssTopTitles.length >= 3) break;
      }
    } catch { /* keep empty */ }
  }

  // 天气（环境感知，fail-soft）
  let weather: string | null = null;
  try {
    const { getWeatherHint } = await import('../shared/weather.js');
    weather = await getWeatherHint();
  } catch { /* keep null */ }

  // 生活状态切换（刚放学/刚睡醒——自主冒泡的天然由头，同步确定性）
  let lifeTransition: string | null = null;
  try {
    const { getLifeTransition } = await import('../tracking/school-state.js');
    lifeTransition = getLifeTransition();
  } catch { /* keep null */ }

  // 当时没接的话头（heart pass 但冲 bot 来的）——「想起再回」数据源
  const missed: NonNullable<WorldState['missed']> = [];
  try {
    const { peekMissed } = await import('../meta/missed.js');
    for (const g of groups) {
      const items = await peekMissed(g.chatId);
      for (const it of items.slice(0, 2)) {
        missed.push({
          chatId: g.chatId,
          name: it.name,
          text: it.text,
          ageMin: Math.max(0, Math.floor((now - it.ts) / 60)),
          ...(it.kind ? { kind: it.kind } : {}),
        });
      }
    }
  } catch { /* keep empty */ }

  // self-play 冷却
  let selfPlayCooldownLeftSec = 0;
  try {
    const lastRaw = await redis.get(SELFPLAY_LAST_KEY);
    if (lastRaw) {
      const left = e.SELF_PLAY_COOLDOWN_SEC - (now - parseInt(lastRaw, 10));
      selfPlayCooldownLeftSec = Math.max(0, left);
    }
  } catch { /* keep 0 */ }

  // 上次关心主人（proactive-thinker 的 Redis key，兼容旧 cron 共存期）
  let lastCareAgoSec = Number.MAX_SAFE_INTEGER;
  try {
    const raw = await redis.get(LAST_CARE_KEY + e.MASTER_UID);
    if (raw) lastCareAgoSec = now - parseInt(raw, 10);
  } catch { /* keep max */ }

  // 熟面孔缺席检测(Opus 评审: 主动消息要有理由——"想起某人三天没出现")。
  // 从 chat_relationships 找 3+ 天没交互且累计交互 ≥5 次的用户;只取最近活跃群。
  let absentUsers: WorldState['absentUsers'] = [];
  if (e.UNIFIED_TICK_ABSENT_USERS_ENABLED && groups.length > 0) {
    try {
      const { getDb } = await import('../db/sqlite.js');
      const absentCutoff = now - 3 * 86400;
      const activeChatIds = groups.map((g) => g.chatId);
      const placeholders = activeChatIds.map(() => '?').join(',');
      const rows = getDb()
        .prepare(
          `SELECT r.chat_id AS chatId, r.uid AS uid, r.last_interaction_at AS lastAt,
                  COALESCE(
                    NULLIF(TRIM(p.sender_tag), ''),
                    NULLIF(TRIM(p.full_name), ''),
                    NULLIF(TRIM(p.username), ''),
                    CAST(r.uid AS TEXT)
                  ) AS name
           FROM chat_relationships r
           LEFT JOIN user_profiles p ON p.chat_id = r.chat_id AND p.uid = r.uid
           WHERE r.chat_id IN (${placeholders}) AND r.interaction_count >= 5 AND r.last_interaction_at < ?
           ORDER BY r.last_interaction_at ASC LIMIT 6`,
        )
        .all(...activeChatIds, absentCutoff) as {
        chatId: number; uid: number; name: string; lastAt: number;
      }[];
      absentUsers = rows
        .filter((r) => r.uid > 0 && isPlausibleDisplayName(String(r.name ?? '')))
        .map((r) => ({
          chatId: r.chatId,
          uid: r.uid,
          name: String(r.name).trim().slice(0, 32),
          absentDays: Math.max(1, Math.floor((now - r.lastAt) / 86400)),
        }));
    } catch (err) {
      logger.debug({ err }, 'unified tick: absent users query failed');
    }
  }

  // 群话题 + 自己的最近叙事（2026-08-19 自主性修复：世界状态没「料」→ 决策只有 quiet）。
  // topics: 各活跃群当前话题（topic-registry，每群取前 2）；recentDigests: 最近 3 条
  // session digest（bot 自己刚做过/还在等的事，延续性比沉默分钟数更能驱动有意义的动作）。
  const topics: NonNullable<WorldState['topics']> = [];
  try {
    const { getActiveTopics } = await import('../tracking/topic-registry.js');
    // H4 bandit 排序：同群话题按平均 reward 排，好话题排前（LLM 先看到好选项）。
    // 无分数时原序（行为零变化）；失败回退原序。
    for (const g of groups) {
      try {
        const live = getActiveTopics(g.chatId, 2);
        try {
          const { getTopicScores } = await import('../tracking/topic-bandit.js');
          const sm = new Map(getTopicScores(g.chatId).map((r) => [r.label, r.pulls > 0 ? r.reward / r.pulls : 0]));
          live.sort((a, b) => (sm.get(b.label) ?? 0) - (sm.get(a.label) ?? 0));
        } catch { /* keep registry order */ }
        for (const t of live) {
          topics.push({ chatId: g.chatId, label: t.label });
        }
      } catch { /* skip chat */ }
    }
  } catch { /* keep empty */ }

  // Scoped digests remain available to their own Meta session. A global planner
  // must never fall back to the legacy Redis list containing mixed private text.
  const recentDigests: string[] = [];

  // A taste score, group membership or a short excerpt is not public provenance.
  // Keep legacy state shape without collecting original-message forwarding candidates.
  // Public RSS/web knowledge uses the separate group_speak path.
  const shareCandidates: NonNullable<WorldState['shareCandidates']> = [];

  return {
    hourBeijing: hourBeijing(),
    masterSilentSec,
    masterLastText: masterLastText.slice(0, 400),
    groups,
    shareCandidates,
    absentUsers,
    dueGoals,
    dueDebts,
    rssNewCount,
    rssTopTitles,
    weather,
    lifeTransition,
    missed,
    selfPlayCooldownLeftSec,
    lastCareAgoSec,
    topics,
    recentDigests,
    cognitiveWorkspaces,
    cognitiveRoute,
  };
}

// ── LLM 决策 ─────────────────────────────

function parseTickVerdict(raw: string): TickVerdict | null {
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const obj = JSON.parse(m[0]) as Record<string, unknown>;
    const type = obj['action'];
    const reason = typeof obj['reason'] === 'string' ? (obj['reason'] as string).slice(0, 150) : '';
    if (type === 'care_master') {
      // Legacy text is deliberately ignored: scheduling cannot author a DM reply.
      return { action: { type, text: '' }, reason };
    }
    if (type === 'group_speak' && typeof obj['chatId'] === 'number') {
      return { action: { type, chatId: obj['chatId'] as number }, reason };
    }
    if (type === 'remember_user' && typeof obj['chatId'] === 'number') {
      return {
        action: {
          type,
          chatId: obj['chatId'] as number,
          name: typeof obj['name'] === 'string' ? obj['name'].slice(0, 40) : '',
          absentDays: typeof obj['absentDays'] === 'number' ? (obj['absentDays'] as number) : 3,
        },
        reason,
      };
    }
    if (type === 'self_play' && typeof obj['idea'] === 'string' && (obj['idea'] as string).trim()) {
      const plan = Array.isArray(obj['plan'])
        ? (obj['plan'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 5)
        : [];
      return { action: { type, idea: (obj['idea'] as string).trim().slice(0, 200), plan }, reason };
    }
    if (type === 'check_goal' && typeof obj['goalId'] === 'number') {
      return { action: { type, goalId: obj['goalId'] as number }, reason };
    }
    if (type === 'share'
      && typeof obj['fromChatId'] === 'number'
      && typeof obj['messageId'] === 'number'
      && typeof obj['toChatId'] === 'number') {
      return {
        action: {
          type,
          fromChatId: obj['fromChatId'] as number,
          messageId: obj['messageId'] as number,
          toChatId: obj['toChatId'] as number,
        },
        reason,
      };
    }
    return { action: { type: 'quiet', reason: reason || 'default' }, reason };
  } catch {
    return null;
  }
}

/** decideTick 的外壳超时（ms）。必须 < ai/labels.ts 里 tick usage 的 timeout(45s)，且不能紧于真实延迟。 */
const TICK_RACE_TIMEOUT_MS = 40_000;

const TICK_SYSTEM = `你是一个 AI 猫娘的「节律中枢」。每 5 分钟你醒一次，看一眼世界，决定这一个周期做**一件**事——或者继续安静。

可选动作（只能选一个）：
- care_master: 主人沉默很久了，选择在主人私聊里关心一下。只选动作，最终正文由主人私聊的独立上下文生成。**硬规则：主人沉默 <4h、或上次关心 <4h → 禁止选**。禁止追问自己刚做过的自玩产物（头像/工具/沙盒），禁止复读「喜欢吗/要不要再画」。
- group_speak: 根据群的活跃度、冷场时间和公开资讯，选择一个适合自然开口的目标群。chatId=目标群。只做调度，话题和正文由目标群独立上下文生成，仍可决定保持安静。**没料的硬冒泡不如安静**。
- 频道例外：世界状态里标了「广播频道」的那个目标不是群聊——没人会在那里接话，选它 = 发一条能独立成帖的广播（近事分享/随笔/想法），不是聊天。它的门槛比群高得多：没有真想说的就不要选它，宁可 quiet。
- remember_user: 世界状态里有熟面孔好几天没出现了，在对应群里自然地提一句。只选 chatId；实际称呼和缺席天数由目标会话的宿主查询提供，不编造人名。这是"想起朋友"不是"查户口"。没有缺席记录时不该选。
- self_play: 大家都沉默、自己也休息够了，自己找点事做（写代码/探索/搜点有意思的东西）。idea+plan。自玩是私下练习，别为了表演而自玩；但玩出了真有意思的东西（画了好玩的/挖到冷知识/写成个小工具）可以自然地分享给群里或主人一次。
- check_goal: 有到期关注目标，去查查进展。goalId。
- quiet: 没什么值得做的——这是最常见的答案，硬找事做不如安静。深夜、刚说过话、没什么新鲜事时选它。
- note_impulse: 你自己起过个念头但还没说出口（见「你自已没说出口的念头」），而现在**不是开口的时候**。选它=把那个念头记下来，**不会发给任何人**。这是你唯一的"做了但没人看见"的动作——真人也会把话咽回去但记在心里。
- remember_thread: 有一件你想回头再管的事（同上来源），选它=挂到"以后再说"的清单上，**不会发给任何人**。

判断原则（像真人，不像机器）：
- 真人不会每 5 分钟都想说话。quiet 仍是常见答案，但**有料就该动**——群里的话题可以跟进、自己刚做成的事可以分享、冷场可以自然冒泡。
- 深夜（23-8 点）除非主人刚发过消息，否则 quiet。
- 一个 tick 只干一件事。多件都想做时挑最重要的，其他的下个 tick 再说。
- 上下文里刚出现过你自己的自玩汇报时，下一周期优先 quiet，不要用 care_master 继续推销。
- 不自动跨会话转发聊天原文：普通群不代表公开来源，兴趣打分也不是分享许可。公开网页、RSS 新闻等知识可以通过 group_speak 自然分享；同会话的正常引用回复不受影响。

只输出 JSON：{"action": "quiet|care_master|group_speak|remember_user|self_play|check_goal|note_impulse|remember_thread", "chatId": 数字(可选), "goalId": 数字(可选), "idea": "…"(可选), "plan": ["…"](可选), "about": "…"(note_impulse/remember_thread 时写你要记的是什么), "reason": "一句话为什么"}`;

/** Global scheduling needs cadence metadata, never conversation prose from another scope. */
function projectGlobalPlanningState(state: WorldState): WorldState {
  const route = state.cognitiveRoute;
  const cognitiveRoute: CognitiveRoutingDecision | undefined = route
    && ['fast', 'deep', 'background'].includes(route.route) && Number.isFinite(route.score)
    ? { route: route.route, score: Math.max(0, Math.min(100, route.score)), signals: [],
      primarySignal: null, reason: '', shouldUseWorkspace: false }
    : undefined;
  return {
    hourBeijing: state.hourBeijing,
    masterSilentSec: state.masterSilentSec,
    masterLastText: '',
    groups: state.groups.map(g => ({ chatId: g.chatId, silentSec: g.silentSec, botSilentSec: g.botSilentSec, lastTexts: '', ...(g.kind ? { kind: g.kind } : {}) })),
    absentUsers: (state.absentUsers ?? []).map(u => ({ chatId: u.chatId, uid: u.uid, absentDays: u.absentDays, name: '' })),
    dueGoals: state.dueGoals.map(g => ({ id: g.id, topic: '(在目标会话内读取)', lastFinding: null })),
    dueDebts: (state.dueDebts ?? []).map(d => ({ id: d.id, kind: 'scoped', chatId: d.chatId, statement: '' })),
    missed: (state.missed ?? []).map(m => ({ chatId: m.chatId, name: '', text: '', ageMin: m.ageMin, kind: m.kind })),
    // These inputs originate in the public RSS/weather feed and the bot's own clock.
    rssNewCount: state.rssNewCount,
    rssTopTitles: state.rssTopTitles,
    weather: state.weather,
    lifeTransition: state.lifeTransition,
    selfPlayCooldownLeftSec: state.selfPlayCooldownLeftSec,
    lastCareAgoSec: state.lastCareAgoSec,
    cognitiveRoute,
  };
}

/** 单次 LLM 决策。失败 → quiet（fail-closed）。 */
export async function decideTick(state: WorldState): Promise<TickVerdict> {
  // Project before both prompt rendering and agenda generation. Keep the caller's
  // full state intact for the chosen target's local generation after scheduling.
  state = projectGlobalPlanningState(state);
  const groupLines = state.groups.length
    ? state.groups
        .map((g) => g.kind === 'channel'
          ? `  频道 ${g.chatId}（你的广播频道，不是群聊）: ${Number.isFinite(g.silentSec) ? `上次发帖 ${Math.floor(g.silentSec / 60)} 分钟前` : '还没发过帖'}。这里没有人聊天，要发就发能独立成帖的内容，且远比群聊稀少。`
          : `  群 ${g.chatId}: 沉默 ${Math.floor(g.silentSec / 60)} 分钟。最近: ${g.lastTexts.slice(0, 150)}`)
        .join('\n')
    : '  (无活跃群)';
  const workspaceLines = (state.cognitiveWorkspaces ?? []).slice(0, 3).length
    ? (state.cognitiveWorkspaces ?? []).slice(0, 3).map((workspace) => `  群 ${workspace.chatId}:\n${workspace.text.slice(0, 1200)}`).join('\n')
    : '  (工作区未启用或暂无 projection)';
  const routeLine = state.cognitiveRoute
    ? `后台认知路由：${state.cognitiveRoute.route}（score=${state.cognitiveRoute.score}）。仅保留调度元数据，不授予发送、工具或 Agency 权限。`
    : '后台认知路由：未启用（保持统一唤醒的 legacy 读取预算）。';
  const goalLines = state.dueGoals.length
    ? state.dueGoals.map((g) => `  goal#${g.id}: 「${g.topic}」${g.lastFinding ? `上次发现: ${g.lastFinding.slice(0, 60)}` : '(首次检查)'}`).join('\n')
    : '  (无到期目标)';
  const debtLines = (state.dueDebts ?? []).length
    ? state.dueDebts!.map((d) => `  debt#${d.id}(${d.kind}, 群 ${d.chatId}): ${d.statement.slice(0, 80)}`).join('\n')
    : '  (没有到期债务)';
  const absentLines = (state.absentUsers ?? []).length
    ? state.absentUsers
        .map((u) => `  群 ${u.chatId} 有熟面孔已 ${u.absentDays} 天没出现（称呼仅在原会话读取）`)
        .join('\n')
    : '  (没有长时间缺席的熟面孔)';
  const topicLines = (state.topics ?? []).length
    ? state.topics!.map((t) => `  群 ${t.chatId}: 「${t.label}」`).join('\n')
    : '  (没有明显话题)';
  const digestLines = (state.recentDigests ?? []).length
    ? state.recentDigests!.map((d) => `  - ${d}`).join('\n')
    : '  (没有)';
  const missedLines = (state.missed ?? []).length
    ? state.missed!
        .map((m) =>
          m.kind === 'join'
            ? `  群 ${m.chatId}: ${m.name} 刚进群（${m.ageMin}分钟前）——可以自然欢迎一句`
            : `  群 ${m.chatId}: ${m.name}（${m.ageMin}分钟前）: 「${m.text}」`,
        )
        .join('\n')
    : '  (没有)';
  // Per-chat impulse prose remains in its own conversation; the global planner
  // must not turn an unspoken thought from A into a reason to speak in B.

// Phase 3 drives（只做 scorer + suppressor 提示，不决策）：世界状态派生
  // drive 值 → 候选动作按期望增益排序 → 拼进 prompt 给 LLM 看。fail-soft：
  // 任一步抛错 → driveLines 空，prompt 与改造前逐字节一致。
  let driveLines: string[] = [];
  try {
    const { deriveDriveValues, scoreAction } = await import('../core/drives/score.js');
    const { proposeActions, formatProposals } = await import('../core/agenda/proposals.js');
    const { setDriveValue, getDrives } = await import('../core/drives/store.js');
    const values = deriveDriveValues({
      masterSilentSec: state.masterSilentSec,
      lastCareAgoSec: state.lastCareAgoSec,
      groups: state.groups,
      dueGoals: state.dueGoals,
      rssNewCount: state.rssNewCount,
      absentUsers: state.absentUsers ?? [],
      selfPlayCooldownLeftSec: state.selfPlayCooldownLeftSec,
      lifeTransition: state.lifeTransition ?? null,
    });
    for (const d of ['connection', 'curiosity', 'competence', 'autonomy'] as const) {
      setDriveValue(d, values[d]);
    }
    const actions = proposeActions({
      world: {
        masterSilentSec: state.masterSilentSec,
        lastCareAgoSec: state.lastCareAgoSec,
        groups: state.groups,
        dueGoals: state.dueGoals,
        rssNewCount: state.rssNewCount,
        absentUsers: state.absentUsers ?? [],
        selfPlayCooldownLeftSec: state.selfPlayCooldownLeftSec,
        lifeTransition: state.lifeTransition ?? null,
        // Ignore even caller-supplied legacy candidates: they have no public provenance.
        shareCandidates: [],
        // 它自己起过、没说出口的念头：影子判定 speak 而线上最终静默的那批。
        // 这是目前唯一现成的"我有自己的事"来源（goals.origin='self' 是 0 行），
        // 而且内容就是它当时自己想说的话，不是我替它编的。
        unactedImpulses: [],
      },
      masterConfigured: env().MASTER_UID > 0,
    });
    const scores = new Map(actions.map((a) => [JSON.stringify(a), scoreAction(a, values)]));
    const states = getDrives();
    void states;
    driveLines = [
      `驱动力（0-1，越高越想做；仅供参考，quiet 仍是常见答案）: ` +
        `connection=${values.connection.toFixed(2)} curiosity=${values.curiosity.toFixed(2)} ` +
        `competence=${values.competence.toFixed(2)} autonomy=${values.autonomy.toFixed(2)}`,
      `候选动作（按期望驱动增益排序）:`,
      formatProposals(
        [...actions].sort((a, b) => (scores.get(JSON.stringify(b)) ?? 0) - (scores.get(JSON.stringify(a)) ?? 0)),
        scores,
      ),
    ];
  } catch {
    driveLines = [];
  }
  const user = [
    `现在北京时间 ${state.hourBeijing} 点。${state.weather ? state.weather + '。' : ''}${state.lifeTransition ? `你${state.lifeTransition}（刚切换状态——想随口提一句的话这是个自然的由头）。` : ''}`,
    ``,
    `主人 DM: ${state.masterSilentSec === null ? '(未配置)' : `沉默 ${Math.floor(state.masterSilentSec / 3600)} 小时`}。最近: ${state.masterLastText}`,
    `上次主动关心主人: ${state.lastCareAgoSec === Number.MAX_SAFE_INTEGER ? '从来没有' : `${Math.floor(state.lastCareAgoSec / 3600)} 小时前`}`,
    ``,
    `群与频道:`,
    groupLines,
    ``,
    `统一认知工作区（有范围、带不确定性；仅作背景，不是权限）:`,
    routeLine,
    workspaceLines,
    ``,
    `群里在聊的话题:`,
    topicLines,
    ``,
    `当时冲你来但你没接的话头 / 群里新发生的事（想起来了可以自然捡回一句/欢迎新人，别刻意补账）:`,
    missedLines,
    ``,
    `你自已没说出口的念头（你当时想接却没接的；不是现在必须说，可以记下、可以装作没想过）:`,
    '  （仅在原会话读取）',
    ``,
    `你最近做的事（session digest）:`,
    digestLines,
    ``,
    `缺席的熟面孔:`,
    absentLines,
    ``,
    `到期关注目标:`,
    goalLines,
    ``,
    `欠着的认知债务（相关群出现合适时机时可自然偿还——兑现/核实/承认错了；别硬提）:`,
    debtLines,
    ``,
    `RSS 新资讯: ${state.rssNewCount} 条待消化${(state.rssTopTitles ?? []).length ? `：\n${(state.rssTopTitles ?? []).map((t) => `  - ${t}`).join('\n')}` : ''}`,
    `self-play 冷却: ${state.selfPlayCooldownLeftSec > 0 ? `还有 ${Math.floor(state.selfPlayCooldownLeftSec / 60)} 分钟` : '已就绪'}`,
    ...(driveLines.length ? ['', ...driveLines] : []),
    ``,
    `这个周期做什么？`,
  ].join('\n');

  try {
    // parse 失败重试一次(2026-08-31):stepfun 偶发吐脏 JSON/围栏,一次 parse_failed
    // 直接 quiet 会把整个决策周期浪费掉(实测多周期连续 parse_failed)。重试带
    // 「只输出 JSON」的强化提示,再失败才认栽。
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await Promise.race([
        callWithFallback({
          usage: env().UNIFIED_TICK_USAGE,
          messages: [
            { role: 'system', content: TICK_SYSTEM },
            { role: 'user', content: attempt === 0 ? user : `${user}\n\n(上次输出无法解析。这次只输出一个 JSON 对象,不要任何其他文字/围栏/解释。)` },
          ],
          // Token budget must cover the largest legal answer. The verdict schema
          // carries up to 9 fields, and `text`/`idea`/`plan`/`reason` are all
          // free-form Chinese — measured 2026-09-18: at 400 tokens this failed
          // 1057 times in 24h, 1033 of them returning EMPTY content and the rest
          // truncated mid-field (e.g. `{"action": "care_master", "text`).
          // Same class of bug as the shadow's 600-token budget.
          maxTokens: 1500,
          temperature: attempt === 0 ? 0.7 : 0.3,
          // tick 是 5 分钟一次的后台决策，不怕等。judge 链被十几个后台调用共用，到点常撞上
          // 别人占满的在飞坑：09-25→10-01 共 797 次 quiet 里 794 次 llm_failed（skipped 的
          // coolingForSec 全是 0——是在飞上限，不是冷却）。不等的话自主决策循环实际上不在运转。
          waitIfCooling: true,
        }),
        // 外壳超时要比底层请求的 usage.timeout（tick = 45s）略短、且不能比真实延迟还紧。
        // 原来 25s：改用独立 tick 链（mimo）后，线上 usage=tick 的平均延迟是 18.7s（n=35，
        // prompt 带世界状态/群摘要/目标/债务/工作区，比探针长得多），3 小时 36 次里 10 次是
        // tick_timeout——外壳先到就放弃，底层请求却还占着在飞坑到 45s。放宽到 40s。
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('tick_timeout')), TICK_RACE_TIMEOUT_MS)),
      ]);
      const verdict = parseTickVerdict(res.content ?? '');
      // 每次决策调用的真实耗时留痕：metrics 只有 sum/count（平均 18.7s），看不出尾部。
      // 要判断外壳超时该放多宽，需要分布，不是平均值。
      logger.info({ attempt, latencyMs: res.latencyMs, parsed: verdict !== null }, 'tick decision call finished');
      if (verdict) return verdict;
      logger.warn({ attempt, raw: (res.content ?? '').slice(0, 120) }, 'tick verdict unparseable, retrying');
    }
    return { action: { type: 'quiet', reason: 'parse_failed' }, reason: 'parse_failed' };
  } catch (err) {
    // 原来是 debug 级，而线上 LOG_LEVEL=info：tick 失败时看不到真实原因，只能靠相邻日志间接推断
    // （797 次 llm_failed 追了两轮才定位到在飞上限，第一版修复又因为看不见原因而改错了 label）。
    // 一个 5 分钟一次的决策循环，失败就该让人看见——量级最多每天几百行，不是噪声。
    const e = err instanceof Error ? err : new Error(String(err));
    logger.warn(
      { usage: env().UNIFIED_TICK_USAGE, errName: e.name, errMsg: e.message.slice(0, 200) },
      'decideTick failed (fail-quiet)',
    );
    return { action: { type: 'quiet', reason: 'llm_failed' }, reason: 'llm_failed' };
  }
}

// ── 动作执行（映射到既有执行器，执行保留）─────

/**
 * 把这次 tick 的判断写进认知账本。
 *
 * 此前 unified-tick 全文 0 次写 cognitive_events——它选了什么、被哪条否决链
 * veto 掉、为什么 quiet，全部只落在日志里。后果是结构性的：`own_action_result`
 * 32 条而 `bot_delivery` 1092 条（2.9%），且 32 条 causation_id 全空，
 * 系统没有任何办法回答"这是我自己的选择吗"。
 * 在账本看不见自己的选择之前，"主观能动性"的任何指标都不可测。
 *
 * 纯 host 写入，零 token。fail-soft：写失败不影响 tick 本身。
 */
async function recordTickVerdict(input: {
  chosen: string;
  vetoed: Array<{ action: string; reason: string }>;
  reason: string;
  goalId?: number;
}): Promise<void> {
  try {
    const { appendCognitiveEvent } = await import('../agent/cognitive-events.js');
    if (!appendCognitiveEvent) return;
    const now = Math.floor(Date.now() / 1000);
    appendCognitiveEvent({
      type: 'tick_verdict',
      source: 'scheduler',
      scope: { visibility: 'global' },
      occurredAt: now,
      correlationId: `tick:${now}`,
      fact: {
        schema: 'tick_verdict.v1',
        chosen: input.chosen,
        vetoed: input.vetoed.slice(0, 6),
        reason: input.reason.slice(0, 120),
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
      },
    });
  } catch (err) {
    // 记账失败的可见性很重要：这个功能的全部意义就是"账本能看见 tick 的选择"，
    // 静默失败会让它看起来像 tick 没做决定。绝不拦 tick，但必须留痕。
    logger.warn({ err: err instanceof Error ? err.message : String(err), chosen: input.chosen }, 'tick verdict NOT recorded');
  }
}

/**
 * Nyat Trench · L1 沟壁——tick 路径的发送前硬闸。
 *
 * 为什么必须在这里也有一道：**生产里 1572 次群发送全部带引用锚点**，也就是说
 * "主动发言"根本不走 host-api 的 sendText（那是被点名才走的路），而是走这里
 * 直接调 telegram.sendMessage。第一版闸门只加在 host-api，等于加在没有流量的
 * 那条路上——这正是"接上了但是死的"的又一种形态。
 *
 * 判据与 host-api 完全一致：**只拦主动发言**（tick 的这几个分支天生全是主动发言），
 * 拦下时把"你嗓子有点哑"作为事实写进 tick_verdict 的 vetoed，而不是静默丢弃。
 */
async function trenchGateAllows(chatId: number): Promise<{ ok: boolean; why?: string }> {
  // Nyat Trench L1 包络：tick 的发送不走 host-api（那是被点名才走的路），
  // 所以包络必须在这里也接一次——否则主动发言全在边界之外。
  if (env().TRENCH_ENVELOPE_MODE === 'enforce') {
    try {
      const { checkEnvelope } = await import('../nyatos/envelope.js');
      const v = await checkEnvelope(chatId, false);   // tick 的发言天生是主动发言
      if (!v.ok) return { ok: false, why: `envelope:${v.why ?? 'blocked'}` };
    } catch { /* fail-open */ }
  }
  if (!env().TRENCH_GATE_ENABLED) return { ok: true };
  try {
    const { canSpeakActively, activeSpeechCooldownRemainingSec } = await import('../nyatos/budget.js');
    const [allowed, cooldownLeft] = await Promise.all([
      canSpeakActively(chatId),
      activeSpeechCooldownRemainingSec(chatId),
    ]);
    if (!allowed) return { ok: false, why: 'budget_spent' };
    if (cooldownLeft > 0) return { ok: false, why: 'just_spoke' };
    return { ok: true };
  } catch {
    return { ok: true }; // 闸门读失败不拦路（fail-open，别让 Redis 抖动静音 bot）
  }
}

async function executeVerdict(verdict: TickVerdict, state: WorldState): Promise<void> {
  const e = env();
  const redis = getRedis();
  const now = Math.floor(Date.now() / 1000);
  const a = verdict.action;

  // Restored history cannot itself authorize a new proactive destination.
  const destinations = a.type === 'care_master' || a.type === 'self_play' ? [e.MASTER_UID]
    : a.type === 'group_speak' || a.type === 'remember_user' ? [a.chatId]
      : a.type === 'share' ? [a.fromChatId, a.toChatId] : [];
  for (const chatId of destinations) {
    // 频道目标豁免 activation 复查：activation 防的是「恢复出来的历史给一个
    // 新目的地授权」，而频道目的地来自主人显式配置（CHANNEL_CHAT_ENABLED +
    // DREAM_JOURNAL_CHAT_ID）；且频道没有成员消息，永远证明不了「激活后有人
    // 活动」，套上去等于把显式配置永久封死。
    const target = state.groups.find(group => group.chatId === chatId);
    if (a.type === 'group_speak' && target?.kind === 'channel') continue;
    const activation = await checkProactiveActivation(chatId, { nowSec: now });
    if (!activation.allowed) {
      logger.info({ action: a.type, reason: activation.reason }, 'unified tick: destination awaiting new human activity');
      return;
    }
  }

  // Phase 3 suppressor（host 侧，LLM 绕不过）：动作所服务的 drive 处于
  // satiation 高位（刚做过同类事）→ 否决，转 quiet。fail-soft：suppressor
  // 任一步抛错 → 不拦，原有否决链继续。
  try {
    if (a.type !== 'quiet') {
      const { suppress } = await import('../core/drives/score.js');
      const { getDrives, satiate } = await import('../core/drives/store.js');
      const candidate = toCandidate(a);
      void satiate;
      if (candidate) {
        const reason = suppress(candidate, getDrives());
        if (reason) {
          logger.info(
            { action: a.type, reason },
            'unified tick: vetoed by drive satiation suppressor',
          );
          await recordTickVerdict({
            chosen: 'quiet',
            vetoed: [{ action: a.type, reason }],
            reason: 'vetoed_by_suppressor',
          });
          return;
        }
      }
    }
  } catch {
    /* suppressor 失败不拦路 */
  }

  switch (a.type) {
    // ── 在场但静默的参与 ────────────────────────────────────────
    // 这两个分支**没有任何 telegram 发送**。它们让主体在有人的环境里也能
    // 做自己的事：把起过的念头记进账本、把想回头的事约下去。
    // 用户侧零可见变化——这是"可以先跑起来再谈开口"的那一层。
    case 'note_impulse': {
      try {
        const { appendCognitiveEvent } = await import('../agent/cognitive-events.js');
        appendCognitiveEvent({
          type: 'tick_verdict',
          source: 'scheduler',
          scope: { visibility: 'chat', chatId: a.chatId },
          occurredAt: now,
          correlationId: `impulse:${a.chatId}:${now}`,
          fact: {
            schema: 'tick_verdict.v1',
            chosen: 'note_impulse',
            vetoed: [],
            reason: verdict.reason,
            about: a.about.slice(0, 120),
          },
        });
        logger.info({ chatId: a.chatId, about: a.about.slice(0, 40) }, 'unified tick: noted own impulse (silent)');
      } catch { /* 记账失败不影响 */ }
      return;
    }

    case 'remember_thread': {
      try {
        const { rememberThread } = await import('../tracking/open-threads.js');
        rememberThread({ chatId: a.chatId, uid: 0, note: a.about, kind: 'waiting' });
        logger.info({ chatId: a.chatId, about: a.about.slice(0, 40) }, 'unified tick: remembered own thread (silent)');
      } catch (err) {
        logger.debug({ err, chatId: a.chatId }, 'remember_thread failed (non-critical)');
      }
      await recordTickVerdict({ chosen: 'remember_thread', vetoed: [], reason: verdict.reason }).catch(() => undefined);
      return;
    }

    case 'quiet':
      logger.info({ reason: verdict.reason }, 'unified tick: quiet');
      await recordTickVerdict({ chosen: 'quiet', vetoed: [], reason: verdict.reason });
      return;

    case 'care_master': {
      if (e.MASTER_UID <= 0) return;
      // 硬否决：prompt 写「沉默 <4h 通常不该选」，但模型仍会连发「头像喜欢吗」类空转。
      // 世界状态已算好 silent/lastCare，这里强制执行，不再赌 LLM 自律。
      if (state.masterSilentSec !== null && state.masterSilentSec < CARE_MASTER_MIN_SILENT_SEC) {
        logger.info(
          { silentSec: state.masterSilentSec },
          'unified tick: care_master vetoed — master not silent long enough',
        );
        return;
      }
      if (state.lastCareAgoSec < CARE_MASTER_MIN_INTERVAL_SEC) {
        logger.info(
          { lastCareAgoSec: state.lastCareAgoSec },
          'unified tick: care_master vetoed — cared too recently',
        );
        return;
      }
      const { generatePersonaProactiveText } = await import('../pipeline/turn/proactive-turn.js');
      const { getBotUid } = await import('../bot/bot.js');
      const text = await generatePersonaProactiveText(e.MASTER_UID, getBotUid(e.MASTER_UID),
        '[主动关心] 主人已经沉默很久，可以基于这段私聊自然关心一句。不要复读问候，不要追问自玩产物；没有合适的话就保持安静。');
      if (!text) return;
      if (text.includes('[object Object]')) {
        logger.info('unified tick: care_master vetoed — corrupt text');
        return;
      }
      // L1 沟壁：主动开口（哪怕是私聊主人）也要过硬闸。私聊不是豁免理由——
      // 豁免给的是"有人叫我"，不是"这个频道是我的"。
      const careGate = await trenchGateAllows(e.MASTER_UID);
      if (!careGate.ok) {
        logger.info({ why: careGate.why }, 'unified tick: care_master BLOCKED by trench gate');
        await recordTickVerdict({
          chosen: 'quiet',
          vetoed: [{ action: 'care_master', reason: `trench_gate:${careGate.why}` }],
          reason: verdict.reason,
        });
        return;
      }
      if (CARE_PEDDLE_RE.test(text)) {
        logger.info('unified tick: care_master vetoed — self-play peddle');
        return;
      }
      const { tryAcquireProactiveSlot, markProactiveSent } = await import('./proactive-coordinator.js');
      if (!(await tryAcquireProactiveSlot(e.MASTER_UID, 'unified-tick'))) return;
      try {
        const { sendMessage } = await import('../bot/sender/telegram.js');
        const { addAssistant } = await import('../pipeline/context/manager.js');
      // Proactive willingness gate — see the group_speak site for rationale.
      try {
        const { runRewardGate } = await import('../pipeline/reward/reward-model.js');
        const { getRecent } = await import('../pipeline/context/manager.js');
        const recent = await getRecent(e.MASTER_UID, 12).catch(() => []);
        const gateVerdict = await runRewardGate(e.MASTER_UID, recent, text, 'proactive');
        if (!gateVerdict.accept) {
          logger.info({ chatId: e.MASTER_UID, why: gateVerdict.reasoning.slice(0, 80) }, 'unified tick: proactive rejected by reward gate');
          return;
        }
      } catch (err) {
        logger.debug({ err, chatId: e.MASTER_UID }, 'reward gate failed (fail-open)');
      }
        const messageId = await sendMessage(e.MASTER_UID, text);
        if (messageId) {
          await addAssistant(e.MASTER_UID, { textContent: text, messageId });
        }
        await redis.set(LAST_CARE_KEY + e.MASTER_UID, String(now));
        await markProactiveSent(e.MASTER_UID, 'unified-tick');
        // 注意：这里**不** satiate('connection')。care_master 是 DM，connection 是
        // 全局 drive；在私聊里关心一次主人就把全局 connection 打满，会让接下来最多
        // 一个半衰期（6h）内所有群里的主动发言（group_speak 同样服务 connection）
        // 全被 suppressor 否决——实测后果：DM 越关心，群里越安静。
        // 防重复由本分支自己的 masterSilentSec / lastCareAgoSec 两道护栏负责，
        // 不需要靠全局 drive 饱和。
        await recordTickVerdict({ chosen: 'care_master', vetoed: [], reason: verdict.reason });
        logger.info('unified tick: cared for master');
      } catch (err) {
        logger.warn({ err }, 'unified tick: care_master send failed');
      }
      return;
    }

    case 'group_speak': {
      // 校验 chatId 是世界状态里的真实群（防模型编造）
      const group = state.groups.find((g) => g.chatId === a.chatId);
      if (!group) {
        logger.info({ chatId: a.chatId }, 'unified tick: group_speak rejected — unknown chat');
        return;
      }
      const isChannel = group.kind === 'channel';
      if (!isChannel && group.silentSec < GROUP_SPEAK_MIN_SILENT_SEC) {
        logger.info(
          { chatId: a.chatId, silentSec: group.silentSec },
          'unified tick: group_speak vetoed — not cold enough',
        );
        return;
      }
      if (isChannel) {
        // 频道门禁（独立于群聊）：每日上限 + 最小间隔，宿主强制，LLM 绕不过。
        // 「冷场」对频道无意义——它永远是冷的；稀少本身就是门禁。
        const channelGate = evaluateChannelGate(await readChannelPosture(now), now, {
          dailyMax: e.CHANNEL_CHAT_DAILY_MAX,
          minIntervalSec: e.CHANNEL_CHAT_MIN_INTERVAL_SEC,
        });
        if (!channelGate.allowed) {
          logger.info(
            { chatId: a.chatId, reason: channelGate.reason },
            'unified tick: channel_speak vetoed — channel gate',
          );
          await recordTickVerdict({
            chosen: 'quiet',
            vetoed: [{ action: 'group_speak', reason: `channel_gate:${channelGate.reason}` }],
            reason: verdict.reason,
          });
          return;
        }
      } else {
        try {
          const lastPokeRaw = await redis.get(LAST_POKE_PREFIX + a.chatId);
          if (lastPokeRaw) {
            const ago = now - parseInt(lastPokeRaw, 10);
            if (Number.isFinite(ago) && ago < GROUP_POKE_MIN_INTERVAL_SEC) {
              logger.info(
                { chatId: a.chatId, ago },
                'unified tick: group_speak vetoed — poked too recently',
              );
              return;
            }
          }
        } catch { /* fail-open on redis */ }
      }
      const { tryAcquireProactiveSlot, markProactiveSent } = await import('./proactive-coordinator.js');
      if (!(await tryAcquireProactiveSlot(a.chatId, 'unified-tick'))) return;
      const { generatePersonaProactiveText } = await import('../pipeline/turn/proactive-turn.js');
      const { getBotUid } = await import('../bot/bot.js');
      const silentMin = Math.floor(group.silentSec / 60);
      // H4 bandit:该群话题按平均 reward 排序后给写手"先跟哪个好"（pickTopic eps=0 纯 exploit）。
      // 失败/无分 → 不注记（行为零变化）。
      let topicHint = '';
      if (!isChannel) {
        try {
          const { getActiveTopics } = await import('../tracking/topic-registry.js');
          const { pickTopic } = await import('../tracking/topic-bandit.js');
          const labels = getActiveTopics(a.chatId, 4).map((t) => t.label);
          const best = labels.length > 1 ? pickTopic(a.chatId, labels, 0) : labels[0];
          if (best) topicHint = `群里在聊:${labels.join('、')}。优先跟「${best}」(大家之前反响好)。`;
        } catch { /* no hint */ }
      }
      // 把 tick 的开口理由带进去（跟进话题/分享近事/冷场冒泡），别只会「沉默 N 分钟」。
      const why = verdict.reason.trim() ? `开口理由：${verdict.reason.slice(0, 100)}。` : '';
      // 「想起再回」：该群有当时没接的话头/刚进群的新人 → 递给写手，发言成功后清掉（想起是一次性的）
      // 频道没有成员、没有话头可捡，恒空。
      const missedHere = isChannel ? [] : (state.missed ?? []).filter((m) => m.chatId === a.chatId);
      const missedHint = missedHere.length
        ? missedHere
            .map((m) =>
              m.kind === 'join'
                ? `新人 ${m.name} 刚进群，自然欢迎一句`
                : `${m.name}说「${m.text.slice(0, 60)}」当时没接——想起来了可以自然捡回`,
            )
            .map((s) => `可以捡的话头：${s}。`)
            .join('')
        : '';
      const text = await generatePersonaProactiveText(
        a.chatId,
        getBotUid(a.chatId),
        isChannel
          ? `[主动发帖·广播频道] ${why}这是你的 Telegram 广播频道，不是群聊：没有人会在这里接话或回复你。发一条能独立成帖的内容——分享你最近做的有意思的事、一个想法、或日记之外的一小段随笔。不要 @ 任何人，不要回复某条消息，不要用「大家好/有人在吗」这类群聊口吻。克制：频道发帖远比群聊稀少，没真想说的就保持安静。`
          : `[主动开口] ${why}${topicHint}${missedHint}群里已经沉默 ${silentMin} 分钟。你可以接着群里的话题随口说一句、分享你最近做的有意思的事、或自然发起新话题。禁止自我介绍、禁止「大家好」式开场。`,
        isChannel ? { channel: true } : undefined,
      );
      if (!text) {
        logger.debug({ chatId: a.chatId }, 'unified tick: persona declined group speak');
        return;
      }
      // Proactive willingness gate (reward model): the text is written but not
      // yet sent — exactly the moment this judge exists for. Its own header says
      // it "replaces a flat probability with a content-aware decision", and the
      // #1 failure mode of proactive bots is interrupting when unwanted.
      // Fail-OPEN by design: a gate outage must never silence the bot.
      try {
        const { runRewardGate } = await import('../pipeline/reward/reward-model.js');
        const { getRecent } = await import('../pipeline/context/manager.js');
        const recent = await getRecent(a.chatId, 12).catch(() => []);
        const verdict2 = await runRewardGate(a.chatId, recent, text, 'proactive');
        if (!verdict2.accept) {
          logger.info(
            { chatId: a.chatId, why: verdict2.reasoning.slice(0, 80) },
            'unified tick: group_speak rejected by reward gate',
          );
          return;
        }
      } catch (err) {
        logger.debug({ err, chatId: a.chatId }, 'reward gate failed (fail-open)');
      }
      // L1 沟壁：主动发言的发送前硬闸（见 trenchGateAllows 的说明）
      const gate = await trenchGateAllows(a.chatId);
      if (!gate.ok) {
        logger.info({ chatId: a.chatId, why: gate.why }, 'unified tick: group_speak BLOCKED by trench gate');
        await recordTickVerdict({
          chosen: 'quiet',
          vetoed: [{ action: 'group_speak', reason: `trench_gate:${gate.why}` }],
          reason: verdict.reason,
        });
        return;
      }
      const { sendMessage } = await import('../bot/sender/telegram.js');
      const { addAssistant } = await import('../pipeline/context/manager.js');
      let channelReservation: ChannelReservation | null = null;
      if (isChannel) {
        const reserved = await reserveChannelPost(Math.floor(Date.now() / 1000), {
          dailyMax: e.CHANNEL_CHAT_DAILY_MAX,
          minIntervalSec: e.CHANNEL_CHAT_MIN_INTERVAL_SEC,
        });
        if (!reserved.allowed) {
          logger.info({ chatId: a.chatId, reason: reserved.reason }, 'unified tick: channel_speak vetoed — concurrent channel reservation');
          await recordTickVerdict({
            chosen: 'quiet',
            vetoed: [{ action: 'group_speak', reason: `channel_gate:${reserved.reason}` }],
            reason: verdict.reason,
          });
          return;
        }
        channelReservation = reserved.reservation;
      }
      let messageId = 0;
      try {
        messageId = await sendMessage(a.chatId, text);
      } catch (err) {
        if (channelReservation) {
          if (deliveryFailureStatus(err, true) === 'unknown') {
            await holdChannelAccounting(Math.floor(Date.now() / 1000), e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'ambiguous_delivery', channelReservation.token);
          } else {
            await releaseChannelPost(channelReservation.token).catch(() => {});
          }
        }
        logger.warn({ err, chatId: a.chatId }, 'unified tick: group unavailable, skipping group_speak');
        return;
      }
      if (channelReservation) {
        if (messageId) {
          const committed = await commitChannelPost(channelReservation, Math.floor(Date.now() / 1000)).catch((err) => {
            logger.error({ err, chatId: a.chatId }, 'Confirmed channel post accounting failed; keeping gate closed');
            return false;
          });
          if (!committed) {
            await holdChannelAccounting(Math.floor(Date.now() / 1000), e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'commit_failed', channelReservation.token);
            logger.error({ chatId: a.chatId }, 'Confirmed channel post was not accounted; channel gate held closed');
          }
        } else {
          await holdChannelAccounting(Math.floor(Date.now() / 1000), e.CHANNEL_CHAT_MIN_INTERVAL_SEC, 'missing_receipt', channelReservation.token);
        }
      }
      if (messageId) {
        await addAssistant(a.chatId, { textContent: text, messageId });
        // H4 pull: 这次主动开口跟的话题算一次 pull，后续 reaction/reply 反馈会折成 reward。
        try {
          const { recordPull } = await import('../tracking/topic-bandit.js');
          const m = topicHint.match(/优先跟「(.+?)」/);
          if (m?.[1]) recordPull(a.chatId, m[1]);
        } catch { /* non-critical */ }
        // ── 主动发言进账（2026-09-19）────────────────────────────
        // 此前 unified-tick 一次都没写过 self_replies / pending，于是"主动开口被无视"
        // 这件事**在系统里不存在**：2828 行 self_replies 里 34 行有 outcome，
        // 34 行全部是 reactive（trigger_uid<>0）；trigger_uid=0 的 7 行全 unknown。
        // 折衷方案（"想不想不变、时机学会"）的第一周工作量就是这条线——
        // 没有它，"被无视"连判定都产不出，遑论学习。
        // trigger_uid=0 = 主动，trigger_msg_id=null = 无触发消息。
        try {
          const { recordSelfReply } = await import('../tracking/self-history.js');
          recordSelfReply(a.chatId, 0, null, text, messageId);
        } catch (err) {
          logger.debug({ err, chatId: a.chatId }, 'unified tick: recordSelfReply failed (non-critical)');
        }
        try {
          const { recordReply } = await import('../tracking/outcome.js');
          // 位置参数：botMessageId / triggerMessageId(null=无触发) / triggerUserId(0=主动)
          // / triggerText('' 因为没人触发) / replyText / action
          // triggerMessageId=0 / triggerUserId=0 是本仓库"没有触发者"的既有记号
          // （outcome.ts 自己用 `?? 0`），主动发言本来就没有触发消息。
          await recordReply(a.chatId, messageId, 0, 0, '', text, 'group_speak');
        } catch (err) {
          logger.debug({ err, chatId: a.chatId }, 'unified tick: outcome recordReply failed (non-critical)');
        }
      }
      if (missedHere.length) {
        try {
          const { clearMissed } = await import('../meta/missed.js');
          await clearMissed(a.chatId);
        } catch { /* non-critical */ }
      }
      await redis.set(LAST_POKE_PREFIX + a.chatId, String(now));
      if (isChannel && messageId) {
        logger.info({ chatId: a.chatId }, 'unified tick: spoke in channel');
      }
      await markProactiveSent(a.chatId, 'unified-tick');
      if (env().TRENCH_ENVELOPE_MODE !== 'off') void import('../nyatos/envelope.js').then((m) => m.spendEnvelope(a.chatId)).catch(() => {});
      // L0：主动发言也要抽气压（同 host-api 的发送路径，两条路都不能漏）
      void import('../nyatos/trench.js').then((m) => m.releasePressure(a.chatId)).catch(() => {});
      // Phase 3 satiate：刚主动开过口 → connection 抑制（防连 tick 刷屏）
      try {
        const { satiate } = await import('../core/drives/store.js');
        satiate('connection');
      } catch { /* non-critical */ }
      await recordTickVerdict({ chosen: 'group_speak', vetoed: [], reason: verdict.reason });
      logger.info({ chatId: a.chatId }, 'unified tick: spoke in group');
      return;
    }

    case 'remember_user': {
      const match = state.absentUsers.find(
        (u) => u.chatId === a.chatId && (!a.name || u.name === a.name || u.name.includes(a.name) || a.name.includes(u.name)),
      );
      if (!match) {
        logger.info(
          { chatId: a.chatId, name: a.name },
          'unified tick: remember_user rejected — not in absentUsers',
        );
        return;
      }
      if (!isPlausibleDisplayName(match.name)) {
        logger.info({ name: match.name }, 'unified tick: remember_user rejected — bad name');
        return;
      }
      const group = state.groups.find((g) => g.chatId === a.chatId);
      if (!group || group.silentSec < GROUP_SPEAK_MIN_SILENT_SEC) {
        logger.info(
          { chatId: a.chatId, silentSec: group?.silentSec },
          'unified tick: remember_user vetoed — group not quiet',
        );
        return;
      }
      const rememberKey = REMEMBER_USER_KEY + `${a.chatId}:${match.uid}`;
      try {
        const lastRaw = await redis.get(rememberKey);
        if (lastRaw) {
          const ago = now - parseInt(lastRaw, 10);
          if (Number.isFinite(ago) && ago < REMEMBER_USER_COOLDOWN_SEC) {
            logger.info({ chatId: a.chatId, uid: match.uid, ago }, 'unified tick: remember_user vetoed — cooldown');
            return;
          }
        }
      } catch { /* fail-open */ }
      // L1 沟壁：想起某人也是主动开口，同样过硬闸
      const remGate = await trenchGateAllows(a.chatId);
      if (!remGate.ok) {
        logger.info({ chatId: a.chatId, why: remGate.why }, 'unified tick: remember_user BLOCKED by trench gate');
        await recordTickVerdict({
          chosen: 'quiet',
          vetoed: [{ action: 'remember_user', reason: `trench_gate:${remGate.why}` }],
          reason: verdict.reason,
        });
        return;
      }
      const { tryAcquireProactiveSlot, markProactiveSent } = await import('./proactive-coordinator.js');
      if (!(await tryAcquireProactiveSlot(a.chatId, 'unified-tick-remember'))) return;
      const { generatePersonaProactiveText } = await import('../pipeline/turn/proactive-turn.js');
      const { getBotUid } = await import('../bot/bot.js');
      const text = await generatePersonaProactiveText(
        a.chatId,
        getBotUid(a.chatId),
        `[主动开口·想起某人] ${match.name} 已经 ${match.absentDays} 天没在这个群出现了。自然地提一句 TA(像朋友想起朋友,不是查户口,也别刷屏)。如果群里正好在聊 TA 相关的话题就顺带带一句,否则简单问候一下。禁止自我介绍、禁止「大家好」式开场。`,
      );
      if (!text) {
        logger.debug({ chatId: a.chatId }, 'unified tick: persona declined remember_user');
        return;
      }
      // Proactive willingness gate — see the group_speak site for rationale.
      try {
        const { runRewardGate } = await import('../pipeline/reward/reward-model.js');
        const { getRecent } = await import('../pipeline/context/manager.js');
        const recent = await getRecent(a.chatId, 12).catch(() => []);
        const gateVerdict = await runRewardGate(a.chatId, recent, text, 'proactive');
        if (!gateVerdict.accept) {
          logger.info({ chatId: a.chatId, why: gateVerdict.reasoning.slice(0, 80) }, 'unified tick: proactive rejected by reward gate');
          return;
        }
      } catch (err) {
        logger.debug({ err, chatId: a.chatId }, 'reward gate failed (fail-open)');
      }
      const { sendMessage } = await import('../bot/sender/telegram.js');
      const { addAssistant } = await import('../pipeline/context/manager.js');
      let messageId = 0;
      try {
        messageId = await sendMessage(a.chatId, text);
      } catch (err) {
        logger.warn({ err, chatId: a.chatId }, 'unified tick: group unavailable, skipping remember_user');
        return;
      }
      if (messageId) {
        await addAssistant(a.chatId, { textContent: text, messageId });
      }
      await redis.set(LAST_POKE_PREFIX + a.chatId, String(now));
      await redis.set(rememberKey, String(now), 'EX', REMEMBER_USER_COOLDOWN_SEC);
      await markProactiveSent(a.chatId, 'unified-tick-remember');
      logger.info(
        { chatId: a.chatId, name: match.name, uid: match.uid, absentDays: match.absentDays },
        'unified tick: remembered user',
      );
      return;
    }

    case 'self_play': {
      if (!e.META_SUBAGENT_ENABLED) {
        logger.debug('unified tick: self_play requires the CodeAct worker');
        return;
      }
      if (state.selfPlayCooldownLeftSec > 0) {
        logger.info('unified tick: self_play vetoed by cooldown');
        return;
      }
      if (e.MASTER_UID <= 0) {
        logger.info('unified tick: self_play skipped — no MASTER_UID');
        return;
      }
      const { enqueueCodeActJob } = await import('../subagent/queue.js');
      const planText = a.plan.length ? `\n计划:\n${a.plan.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : '';
      await enqueueCodeActJob(prepareBackgroundTask({
        id: `selfplay_${now}_${Math.floor(Math.random() * 1e6)}`,
        // chatId 仍用主人：沙盒/记忆挂靠身份；host 层 maxText/File=1，
        // 做完有意思可以给主人分享一句(+一个产物文件)，没意思就安静结束（2026-08-19 自主性修复）。
        chatId: e.MASTER_UID,
        contentDirection:
          e.BACKGROUND_PUBLICATION_ENABLED
            ? `自主检查：${a.idea}${planText}。没有人在等回复；只读取和检查。有新的已注册来源时提交发布草稿并 endTask("finding")；没有则 endTask("no_update")。`
            :
          `[selfplay] 自主行动：${a.idea}${planText}\n` +
          `没有人在等你。专心做完，做完了自己评判：` +
          `有意思/值得给主人看 → sendText 分享一句（最多一条；有产物文件可 sendFile 一个），然后 runtime.endTask("做了什么/学到什么")。` +
          `没意思/没做成 → 不发任何消息，直接 runtime.endTask 老实说明。`,
        toneGuidance: '自主、专注、做完再说',
        createdAt: Date.now(),
        status: 'queued',
      },{kind:'self_play',key:'self_play',sinceAt:now * 1000}));
      await redis.set(SELFPLAY_LAST_KEY, String(now));
      // Phase 3 satiate：自玩已派出 → autonomy 抑制（防连着开新坑）
      try {
        const { satiate } = await import('../core/drives/store.js');
        satiate('autonomy');
      } catch { /* non-critical */ }
      logger.info({ idea: a.idea.slice(0, 80) }, 'unified tick: self-play dispatched');
      return;
    }

    case 'check_goal': {
      if (!e.META_SUBAGENT_ENABLED) {
        logger.debug('unified tick: goal checks require the CodeAct worker');
        return;
      }
      if (!state.dueGoals.some((g) => g.id === a.goalId)) {
        logger.info({ goalId: a.goalId }, 'unified tick: check_goal rejected — not due');
        return;
      }
      try {
        const { listGoals, recordCheck, listSubtasks } = await import('../agent/goals.js');
        const goal = listGoals('active').find((g) => g.id === a.goalId);
        if (!goal) return;
        const subtasks = listSubtasks(goal.id);
        const hasSubtasks = subtasks.length > 0;
        const subtaskContext = hasSubtasks
          ? `\n子任务进度：${subtasks.map((s) => `[${s.status}] ${s.description}`).join('；')}。优先推进 status=pending 的子任务。`
          : '';
        const targetChat = goal.chat_id ?? (e.MASTER_UID > 0 ? e.MASTER_UID : 0);
        if (!targetChat) return;
        if (!(await checkProactiveActivation(targetChat, { nowSec: now })).allowed) return;
        const { tryAcquireProactiveSlot, markProactiveSent } = await import('./proactive-coordinator.js');
        if (!e.BACKGROUND_PUBLICATION_ENABLED && !(await tryAcquireProactiveSlot(targetChat, 'unified-tick-goal'))) return;
        // 派发即占坑，避免下个 tick 同一 goal 再入队（真正 finding 仍由 executor 终态覆盖）。
        recordCheck(goal.id, null);
        // 记账：这是 tick 自己的选择。check_goal 是当前最高频的自发动作
        // （日志里连续出现），不记下来账本依旧看不见它在干什么。
        await recordTickVerdict({
          chosen: 'check_goal',
          vetoed: [],
          reason: verdict.reason,
          goalId: goal.id,
        }).catch(() => undefined);
        const { enqueueCodeActJob } = await import('../subagent/queue.js');
        await enqueueCodeActJob(prepareBackgroundTask({
          id: `goal_${goal.id}_${now}_${Math.floor(Math.random() * 1e6)}`,
          chatId: targetChat,
          contentDirection:
            e.BACKGROUND_PUBLICATION_ENABLED
              ? `持续检查目标 ${goal.id}：「${goal.topic}」。${subtaskContext}只读检查；有已注册同会话来源的真实新版本才能提交发布草稿并 endTask("finding")。没有可证明变化就 endTask("no_update")；失败也不自动外发。`
              :
            `[goal:${goal.id}] 持续关注：「${goal.topic}」。` +
            `用 web.search 搜一下最新进展，或翻看最近聊天里有没有相关话题。` +
            (goal.last_finding ? `上次发现：${goal.last_finding}。` : `这是第一次检查。`) +
            `世界可能悄悄变了——主动探查，注意发现没人告诉你的变化(版本更新/价格变动/新消息)。` +
            `**只有和上次发现实质不同的新事实**才 sendText 简短汇报一次(自然分享,不像新闻播报,一两句就收);` +
            `和上次差不多/没有新进展 → 什么都不说直接 endTask("no_update")。` +
            `这件事如果已经办完/兑现了(承诺的事做完了、目标达到了) → endTask("已完成: 怎么完的")，goal 会关闭不再跟进。` +
            `这件事如果办不到(目标不存在/没这个能力/试了但失败) → 不许装完成，老实给这个 chat 说一句办不到的原因，endTask("无法完成: 原因")。` +
            `最后必须 runtime.endTask("found: …"、"no_update"、"已完成: …" 或 "无法完成: …")。` +
            subtaskContext,
          toneGuidance: '自然分享，不像新闻播报',
          createdAt: Date.now(),
          status: 'queued',
        },{kind:'goal',key:String(goal.id),sinceAt:(goal.last_check_at ?? goal.created_at) * 1000}));
        if (!e.BACKGROUND_PUBLICATION_ENABLED) await markProactiveSent(targetChat, 'unified-tick-goal');
        logger.info({ goalId: goal.id, topic: goal.topic.slice(0, 60) }, 'unified tick: goal check dispatched');
      } catch (err) {
        logger.warn({ err, goalId: a.goalId }, 'unified tick: check_goal failed');
      }
      return;
    }

    case 'share': {
      // Legacy/model-invented actions still reach a hard host denial. There is no
      // verified public provenance or complete payload for forwarding by messageId;
      // neither an excerpt nor ordinary-group membership can grant that authority.
      logger.info({ from: a.fromChatId, msg: a.messageId, to: a.toChatId,
        reason: 'source_provenance_unverified' }, 'unified tick: original-message share blocked');
      return;
    }
  }
}

/** Test helper — expose the parser for unit tests. */
export function parseTickVerdictForTest(raw: string): TickVerdict | null {
  return parseTickVerdict(raw);
}

// ── 主入口 ────────────────────────────────

export async function runUnifiedTick(): Promise<void> {
  const e = env();
  try {
    if (!isWithinActiveHours(e.UNIFIED_TICK_HOUR_START, e.UNIFIED_TICK_HOUR_END)) return;
    if (await isAsleep()) {
      logger.debug('unified tick: asleep');
      return;
    }
    const state = await buildWorldState();
    // AGI L5 L3: 群氛围推断 —— 活跃群且 norms 过期/缺失时补一次(便宜链,失败静默)。
    // H4.2: buildWorldState 只取 6 条(3 条拼 lastTexts, recent.slice(-3))，
    // 拼完 split('\n') 只剩 1 行 → recent.length>=5 恒假 → norms 表线上 0 行。
    // 改直查 getRecent 30 条，够 5 条才 infer。
    if (e.GROUP_NORMS_ENABLED) {
      try {
        const { needsRefresh, inferGroupNorms } = await import('../agent/group-norms.js');
        for (const g of state.groups ?? []) {
          if (!needsRefresh(g.chatId, e.GROUP_NORMS_TTL_HOURS * 3600)) continue;
          let recent: string[] = [];
          try {
            const msgs = await getRecent(g.chatId, 30);
            recent = msgs
              .map((m) => (m.textContent || m.captionContent || '').trim())
              .filter((t) => t.length >= 2)
              .slice(-15);
          } catch { /* keep empty */ }
          if (recent.length >= 5) {
            void inferGroupNorms({ chatId: g.chatId, recentMessages: recent }).catch(() => {});
          }
        }
      } catch (err) {
        logger.warn({ err }, 'group norms refresh failed');
      }
    }
    const verdict = await decideTick(state);
    await executeVerdict(verdict, state);
  } catch (err) {
    logger.warn({ err }, 'runUnifiedTick failed');
  }
}
