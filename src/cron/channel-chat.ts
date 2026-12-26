// ────────────────────────────────────────
// Channel-as-chat —— 把日记频道当作一个「群聊」纳入主动发言体系
// ────────────────────────────────────────
//
// 频道（Telegram channel）和群的本质差异：没有成员消息流入，所以群聊那套
// 资格判断（getRecent 有人类消息、activation 后有人活动、冷场 20 分钟）对它
// 全部无意义。频道成为目标的资格只来自主人配置：CHANNEL_CHAT_ENABLED 开，
// 且 DREAM_JOURNAL_CHAT_ID 已配（规范化后即频道 id，不另配第二个 id）。
//
// 发言门禁也因此独立于群聊：群看「冷场多久 + 上次 poke 间隔」，频道看
// 「距上次发帖多久 + 今天发了几条」——广播位天然应该比群聊稀少得多。
// 状态只存两个 Redis 键（上次发帖时刻 + 上海日界的当日计数）和一个短期预订键。
// 所有发布路径先原子预订再发送，成功后才提交计数；读失败在预订路径里 fail-closed，
// 避免广播路径在状态不可读时绕过每日上限或最小间隔。

import { randomUUID } from 'node:crypto';
import { getRedis } from '../db/redis.js';
import { env } from '../env.js';

export const CHANNEL_LAST_POST_KEY = 'xxb:channel_chat:last_post';
export const CHANNEL_DAY_COUNT_PREFIX = 'xxb:channel_chat:day:'; // + YYYY-MM-DD（上海）
export const CHANNEL_RESERVATION_KEY = 'xxb:channel_chat:reservation';
export const CHANNEL_ACCOUNTING_HOLD_KEY = 'xxb:channel_chat:accounting_hold';
export const CHANNEL_COMMIT_PREFIX = 'xxb:channel_chat:commit:';
const CHANNEL_RESERVATION_TTL_SEC = 3600;

/** 与 dream-journal 的规范化一致：1234567890 → -1001234567890；已是负数原样。 */
export function normalizeChannelChatId(raw: number): number {
  if (!raw || !Number.isFinite(raw)) return 0;
  if (raw < 0) return raw;
  return Number(`-100${raw}`);
}

/** Configured destination identity, independent of enablement or verification. */
export function resolveConfiguredChannelChatId(): number | null {
  const id = normalizeChannelChatId(env().DREAM_JOURNAL_CHAT_ID);
  return id !== 0 ? id : null;
}

/**
 * 当前配置下的频道目标 id；开关关或没配日记频道时返回 null。
 * 这是「频道永不成为目标」的总闸：所有调用点都先过这里。
 */
export function resolveChannelChatId(): number | null {
  const e = env();
  if (e.CHANNEL_CHAT_ENABLED !== true) return null;
  const id = resolveConfiguredChannelChatId();
  return id;
}

export type ConfiguredDestinationKind = 'channel' | 'group' | 'unknown';
export interface ConfiguredDestinationResolution {
  id: number;
  kind: ConfiguredDestinationKind;
}

/** Resolve destination identity and Telegram type without enabling channel mode. */
export async function resolveConfiguredDestination(): Promise<ConfiguredDestinationResolution | null> {
  const id = resolveConfiguredChannelChatId();
  if (id === null) return null;
  try {
    const { getBot } = await import('../bot/bot.js');
    const chat = await getBot().api.getChat(id);
    if (chat.type === 'channel') return { id, kind: 'channel' };
    if (chat.type === 'group' || chat.type === 'supergroup') return { id, kind: 'group' };
    return { id, kind: 'unknown' };
  } catch {
    return { id, kind: 'unknown' };
  }
}

/** Resolve the configured destination only when Telegram confirms it is a channel. */
export async function resolveVerifiedChannelChatId(): Promise<number | null> {
  const resolved = await resolveConfiguredDestination();
  return resolved?.kind === 'channel' && env().CHANNEL_CHAT_ENABLED === true ? resolved.id : null;
}

export interface SpeakableChannelInfo {
  configured: boolean;
  enabled: boolean;
  verified: boolean;
  channelId: number | null;
  title: string | null;
  link: string | null;
  memberStatus: string | null;
  canPost: boolean;
}

const SPEAKABLE_CHANNEL_CACHE_TTL_MS = 60_000;
let speakableChannelCache: {
  key: string;
  at: number;
  value: SpeakableChannelInfo;
} | null = null;

export function clearSpeakableChannelCache(): void {
  speakableChannelCache = null;
}

/** Resolve live metadata and posting permission for the configured broadcast channel. */
export async function resolveSpeakableChannelInfo(opts?: { bypassCache?: boolean }): Promise<SpeakableChannelInfo> {
  const e = env();
  const enabled = e.CHANNEL_CHAT_ENABLED === true;
  const configuredId = resolveConfiguredChannelChatId();
  if (configuredId === null) {
    return {
      configured: false,
      enabled,
      verified: false,
      channelId: null,
      title: null,
      link: null,
      memberStatus: null,
      canPost: false,
    };
  }
  const cacheKey = `${enabled ? 1 : 0}:${configuredId}`;
  const nowMs = Date.now();
  if (!opts?.bypassCache && speakableChannelCache && speakableChannelCache.key === cacheKey && nowMs - speakableChannelCache.at < SPEAKABLE_CHANNEL_CACHE_TTL_MS) {
    return speakableChannelCache.value;
  }
  let value: SpeakableChannelInfo = {
    configured: true,
    enabled,
    verified: false,
    channelId: configuredId,
    title: null,
    link: null,
    memberStatus: null,
    canPost: false,
  };
  try {
    const { getBot, getBotUid } = await import('../bot/bot.js');
    const bot = getBot();
    const botUid = getBotUid();
    const [chat, member] = await Promise.all([
      bot.api.getChat(configuredId),
      bot.api.getChatMember(configuredId, botUid),
    ]);
    const chatRec = chat as unknown as Record<string, unknown>;
    const memberRec = member as unknown as Record<string, unknown>;
    const isChannel = chatRec['type'] === 'channel';
    const title = typeof chatRec['title'] === 'string' && chatRec['title'].trim()
      ? chatRec['title'].trim().slice(0, 128)
      : null;
    const username = typeof chatRec['username'] === 'string' && chatRec['username'].trim()
      ? chatRec['username'].trim()
      : null;
    const inviteLink = typeof chatRec['invite_link'] === 'string' && chatRec['invite_link'].trim()
      ? chatRec['invite_link'].trim()
      : null;
    const link = username ? `https://t.me/${username}` : inviteLink;
    const memberStatus = typeof memberRec['status'] === 'string' ? memberRec['status'] : null;
    const canPost = isChannel && (
      memberStatus === 'creator'
      || (memberStatus === 'administrator' && memberRec['can_post_messages'] === true)
    );
    value = {
      configured: true,
      enabled,
      verified: isChannel,
      channelId: configuredId,
      title,
      link,
      memberStatus,
      canPost,
    };
  } catch {
    // Fail-closed on API errors; never claim verified/canPost without a live receipt.
  }
  if (!opts?.bypassCache) {
    speakableChannelCache = { key: cacheKey, at: nowMs, value };
  }
  return value;
}

/** 上海日界的日期戳（与 dream-journal 的 todayStamp 同口径）。 */
export function shanghaiDayStamp(d = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export interface ChannelPosture {
  /** 上次成功发帖的 unix 秒；从未发过为 null。 */
  lastPostAtSec: number | null;
  /** 上海当日已发帖数。 */
  postsToday: number;
}

export async function readChannelPosture(nowSec: number, failClosed = false): Promise<ChannelPosture> {
  const fallback: ChannelPosture = { lastPostAtSec: null, postsToday: 0 };
  try {
    const redis = getRedis();
    const dayKey = CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(nowSec * 1000));
    const [lastRaw, countRaw] = await Promise.all([
      redis.get(CHANNEL_LAST_POST_KEY),
      redis.get(dayKey),
    ]);
    const last = lastRaw === null ? null : Number(lastRaw);
    const count = countRaw === null ? 0 : Number(countRaw);
    const invalidLast = lastRaw !== null && (last === null || !Number.isSafeInteger(last) || last <= 0 || !/^[1-9]\d*$/.test(lastRaw));
    const invalidCount = countRaw !== null && (!Number.isSafeInteger(count) || count < 0 || !/^(?:0|[1-9]\d*)$/.test(countRaw));
    if (invalidLast || invalidCount) {
      if (failClosed) throw new Error('channel_posture_invalid');
      return fallback;
    }
    return { lastPostAtSec: last, postsToday: count };
  } catch (error) {
    if (failClosed) {
      if (error instanceof Error && error.message === 'channel_posture_invalid') throw error;
      throw new Error('channel_posture_unavailable');
    }
    return fallback;
  }
}

export type ChannelGateResult =
  | { allowed: true }
  | { allowed: false; reason: 'daily_cap' | 'min_interval'; retryAfterSec: number };

/**
 * 频道门禁（纯函数，宿主在发送前强制执行，LLM 绕不过）：
 * 当日条数达到上限，或距上次发帖不足最小间隔 → 否决。
 */
export function evaluateChannelGate(
  posture: ChannelPosture,
  nowSec: number,
  limits: { dailyMax: number; minIntervalSec: number },
): ChannelGateResult {
  if (posture.postsToday >= limits.dailyMax) {
    return { allowed: false, reason: 'daily_cap', retryAfterSec: 3600 };
  }
  if (posture.lastPostAtSec !== null) {
    const ago = nowSec - posture.lastPostAtSec;
    if (ago < limits.minIntervalSec) {
      return { allowed: false, reason: 'min_interval', retryAfterSec: limits.minIntervalSec - ago };
    }
  }
  return { allowed: true };
}

export interface ChannelReservation {
  token: string;
  nowSec: number;
}

export type ChannelReservationResult =
  | { allowed: true; reservation: ChannelReservation }
  | { allowed: false; reason: 'daily_cap' | 'min_interval' | 'accounting_hold'; retryAfterSec: number };

/** Atomically exclude concurrent channel publishers, then evaluate the shared posture. */
export async function reserveChannelPost(
  nowSec: number,
  limits: { dailyMax: number; minIntervalSec: number },
): Promise<ChannelReservationResult> {
  const redis = getRedis();
  if (await redis.get(CHANNEL_ACCOUNTING_HOLD_KEY)) {
    return { allowed: false, reason: 'accounting_hold', retryAfterSec: 3600 };
  }
  const token = randomUUID();
  const acquired = await redis.set(CHANNEL_RESERVATION_KEY, token, 'EX', CHANNEL_RESERVATION_TTL_SEC, 'NX');
  if (acquired !== 'OK') return { allowed: false, reason: 'min_interval', retryAfterSec: 1 };
  try {
    if (await redis.get(CHANNEL_ACCOUNTING_HOLD_KEY)) {
      await releaseChannelPost(token);
      return { allowed: false, reason: 'accounting_hold', retryAfterSec: 3600 };
    }
    const gate = evaluateChannelGate(await readChannelPosture(nowSec, true), nowSec, limits);
    if (!gate.allowed) {
      await releaseChannelPost(token);
      return gate;
    }
    return { allowed: true, reservation: { token, nowSec } };
  } catch (error) {
    await releaseChannelPost(token).catch(() => {});
    throw error;
  }
}

/** Compare-and-extend so an expired reservation owner cannot touch a newer one. */
export async function extendChannelPost(token: string, ttlSec: number): Promise<boolean> {
  const result = await getRedis().eval(
    `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) end return 0`,
    1, CHANNEL_RESERVATION_KEY, token, String(ttlSec),
  );
  return result === 1;
}

/** Fail closed across reservation loss until the affected Shanghai day has passed. */
export async function holdChannelAccounting(
  nowSec: number,
  minIntervalSec: number,
  reason: string,
  reservationToken?: string,
): Promise<void> {
  const shanghai = new Date((nowSec + 8 * 3600) * 1000);
  const nextMidnightSec = Math.floor(Date.UTC(
    shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate() + 1,
  ) / 1000) - 8 * 3600;
  const ttl = Math.max(3600, nextMidnightSec - nowSec + 60, minIntervalSec);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await getRedis().set(CHANNEL_ACCOUNTING_HOLD_KEY, reason, 'EX', ttl);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  if (reservationToken && await extendChannelPost(reservationToken, ttl)) return;
  throw lastError instanceof Error ? lastError : new Error('channel_accounting_hold_failed');
}

/** Compare-and-delete so an expired reservation owner cannot release a newer one. */
export async function releaseChannelPost(token: string): Promise<void> {
  await getRedis().eval(
    `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`,
    1, CHANNEL_RESERVATION_KEY, token,
  );
}

/** Commit posture only while still holding the reservation; safe against expiry takeover. */
export async function commitChannelPost(reservation: ChannelReservation, sentAtSec = reservation.nowSec): Promise<boolean> {
  const dayKey = CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(sentAtSec * 1000));
  const receiptKey = CHANNEL_COMMIT_PREFIX + reservation.token;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await getRedis().eval(
        `if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end
         redis.call('set', KEYS[2], ARGV[2])
         local count = redis.call('incr', KEYS[3])
         if count == 1 then redis.call('expire', KEYS[3], 172800) end
         redis.call('set', KEYS[4], ARGV[2])
         redis.call('expire', KEYS[4], 172800)
         redis.call('del', KEYS[1])
         return 1`,
        4, CHANNEL_RESERVATION_KEY, CHANNEL_LAST_POST_KEY, dayKey, receiptKey,
        reservation.token, String(sentAtSec),
      );
      if (result === 1) return true;
      return await getRedis().get(receiptKey) === String(sentAtSec);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  // The message is already confirmed. Keep the gate closed rather than releasing
  // enforcement after losing the accounting write.
  await getRedis().eval(
    `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], 172800) end return 0`,
    1, CHANNEL_RESERVATION_KEY, reservation.token,
  ).catch(() => {});
  throw lastError instanceof Error ? lastError : new Error('channel_post_commit_failed');
}

/** 发送成功后记账：更新上次发帖时刻 + 当日计数（计数键 48h TTL 自然滚动）。 */
export async function recordChannelPost(nowSec: number): Promise<void> {
  const redis = getRedis();
  const dayKey = CHANNEL_DAY_COUNT_PREFIX + shanghaiDayStamp(new Date(nowSec * 1000));
  await redis.set(CHANNEL_LAST_POST_KEY, String(nowSec));
  const count = await redis.incr(dayKey);
  if (count === 1) await redis.expire(dayKey, 48 * 3600);
}
