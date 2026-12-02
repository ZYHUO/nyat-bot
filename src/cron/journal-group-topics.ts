import { env } from '../env.js';
import { getRedis } from '../db/redis.js';
import { getDb } from '../db/sqlite.js';
import { isGroupAllowed } from '../allowlist/allowlist.js';
import { configFromEnv } from '../allowlist/bot-flow.js';
import { findConversationRef, isPlatformInternalId } from '../platform/identity-store.js';
import { getRecent } from '../pipeline/context/manager.js';
import { parseContextRedisKey } from '../pipeline/context/storage-scope.js';
import type { FormattedMessage } from '../shared/types.js';

// The cross-conversation result is closed-vocabulary. In particular it cannot
// carry user-authored text, instructions, room IDs/names, quotes, or timestamps.
const THEMES = [
  ['桌游和电子游戏', /桌游|电子游戏|联机|开黑|打游戏|游戏攻略|steam|minecraft|video game/iu],
  ['吃喝与料理', /好吃|吃饭|火锅|奶茶|咖啡|做饭|菜谱|点外卖|早餐|晚餐|cooking|coffee/iu],
  ['音乐和演出', /歌单|演唱会|音乐|乐队|唱歌|专辑|playlist|concert/iu],
  ['影视、动画和阅读', /电影|动画|动漫|看剧|看书|小说|纪录片|comic|movie|anime/iu],
  ['编程和数码', /编程|写代码|代码|开源|电脑|系统更新|显卡|服务器|github|linux|javascript|python/iu],
  ['天气和四季', /下雨|下雪|降温|晴天|好冷|好热|天气|weather forecast/iu],
  ['运动和户外', /跑步|打球|散步|徒步|骑行|健身|爬山|hiking|workout/iu],
  ['插画和摄影', /画画|画图|摄影|插画|相机|风景照|拍照|sketching|photography/iu],
  ['宠物和小动物', /猫咪|小猫|小狗|宠物|猫粮|狗粮|仓鼠|kitten|puppy/iu],
  ['学习和校园日常', /上课|作业|学习|复习|考试|课表|校园|图书馆|homework|lecture/iu],
] as const;
const CASUAL = '闲聊和日常见闻';

function themesIn(messages: FormattedMessage[], start: number, now: number): Set<string> {
  const seen = new Set<number>();
  const speakers = new Map<string, Set<number>>();
  for (const m of messages) {
    if (m.role !== 'user' || m.isBot || m.isAnonymous || m.isForwarded || m.viaBot
      || !Number.isSafeInteger(m.uid) || m.uid <= 0 || !Number.isFinite(m.timestamp)
      || m.timestamp < start || m.timestamp > now || typeof m.textContent !== 'string') continue;
    const text = m.textContent.slice(0, 800).normalize('NFKC').trim();
    if (!text || /^(?:[/#]|\[QQ )/u.test(text)) continue;
    seen.add(m.uid);
    for (const [tag, pattern] of THEMES) {
      if (!pattern.test(text)) continue;
      let ids = speakers.get(tag);
      if (!ids) speakers.set(tag, ids = new Set());
      ids.add(m.uid);
    }
  }
  const result = new Set([...speakers].filter(([, ids]) => ids.size >= 2).map(([tag]) => tag));
  if (!result.size && seen.size >= 2) result.add(CASUAL);
  return result;
}

/** Only for the operator-enabled background diary; not a general chat-history API. */
export async function listJournalGroupTopics(start: number, now: number, destination: number): Promise<string[]> {
  const e = env();
  if (!e.DREAM_JOURNAL_GROUP_TOPICS) return [];
  const redis = getRedis();
  const tg = /^([1-9]\d*):/.exec(e.BOT_TOKEN)?.[1];
  const qq = new Set((e.ONEBOT_ALLOWED_GROUP_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean));
  const sensitive = new Set(e.MEMORY_SENSITIVE_CHAT_IDS ?? []);
  const ids = await redis.zrangebyscore('xxb:active_groups', start, now).catch(() => [] as string[]);
  const groups = [...new Set(ids.filter(raw => /^-[1-9]\d*$/.test(raw)).map(Number))]
    .filter(id => Number.isSafeInteger(id) && id !== destination && !sensitive.has(id));
  const nativeGroups = new Set(groups.filter(id => !isPlatformInternalId(id)));
  const redisThreads = new Map<number, Set<number>>();
  if (tg && nativeGroups.size > 0) {
    try {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', 'xxb:ctx:v2:*', 'COUNT', '200');
        cursor = next;
        for (const key of keys) {
          if (!key.startsWith('xxb:ctx:v2:["telegram",')) continue;
          const scope = parseContextRedisKey(key);
          if (!scope || scope.accountId !== tg || scope.conversationKind !== 'group'
            || scope.threadId <= 1 || !nativeGroups.has(scope.chatId)) continue;
          let threads = redisThreads.get(scope.chatId);
          if (!threads) redisThreads.set(scope.chatId, threads = new Set());
          threads.add(scope.threadId);
        }
      } while (cursor !== '0');
    } catch { /* Native storage scopes still supply candidates when Redis scan is unavailable. */ }
  }
  const all = new Set<string>();
  for (let offset = 0; offset < groups.length; offset += 6) {
    await Promise.all(groups.slice(offset, offset + 6).map(async chatId => {
      try {
        let topics = [0];
        if (isPlatformInternalId(chatId)) {
          if (!e.ONEBOT_ENABLED || !e.ONEBOT_ACCOUNT_ID) return;
          const ref = findConversationRef(chatId);
          if (ref?.platform !== 'qq' || ref.conversationKind !== 'group'
            || ref.accountId !== e.ONEBOT_ACCOUNT_ID || !qq.has(ref.id)) return;
        } else {
          if (!tg || !await isGroupAllowed(redis, configFromEnv(e), chatId)) return;
          // Forum threads have their own scoped storage; only inspect scopes of this account/group.
          const threads = getDb().prepare(`SELECT thread_id FROM context_storage_scopes
            WHERE platform='telegram' AND account_id=? AND chat_id=? AND conversation_kind='group' AND thread_id>1
            ORDER BY allocation_id DESC`).pluck().all(tg, chatId) as number[];
          topics = [0, ...new Set([...(redisThreads.get(chatId) ?? []), ...threads.filter(t => Number.isSafeInteger(t) && t > 1)])];
        }
        for (const thread of topics) {
          const recent = await getRecent(chatId, 40, thread || undefined).catch(() => []);
          for (const tag of themesIn(recent, start, now)) all.add(tag);
        }
      } catch { /* A group with unavailable or invalid provenance contributes nothing. */ }
    }));
  }
  // Stable list with no per-room breakdown, popularity metrics, or selection bias.
  return [...THEMES.map(([name]) => name), CASUAL].filter(tag => all.has(tag));
}
