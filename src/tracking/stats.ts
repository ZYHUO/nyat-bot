import { getDb } from '../db/sqlite.js';
import { logger } from '../shared/logger.js';
import { beijingDateKey } from '../shared/beijing-time.js';

// 消息与 bot 回复都按 (北京日, chatId) 分桶 —— 跨日时不同日期的增量不会混在一起，
// flush 也不再假设“桶里的日期 == flush 时刻的今天”。
const msgCounts = new Map<string, Map<number, Map<number, number>>>(); // date -> chatId -> uid -> count
const botReplyCounts = new Map<string, Map<number, number>>(); // date -> chatId -> count

export function recordMessage(chatId: number, uid: number, now: Date = new Date()): void {
  const date = beijingDateKey(now);
  let chats = msgCounts.get(date);
  if (!chats) { chats = new Map(); msgCounts.set(date, chats); }
  let users = chats.get(chatId);
  if (!users) { users = new Map(); chats.set(chatId, users); }
  users.set(uid, (users.get(uid) ?? 0) + 1);
}

export function recordBotReply(chatId: number, now: Date = new Date()): void {
  const date = beijingDateKey(now);
  let chats = botReplyCounts.get(date);
  if (!chats) { chats = new Map(); botReplyCounts.set(date, chats); }
  chats.set(chatId, (chats.get(chatId) ?? 0) + 1);
}

interface DailyStatsTopUser {
  uid: number;
  count: number;
}

/**
 * 合并同一 (chat_id, date) 的 top_users，而不是整列覆盖。
 * 上一次 flush 已写入的计数 + 这次 flush 的增量 → 取前 10。
 */
function mergeTopUsers(existingJson: string | null | undefined, incoming: DailyStatsTopUser[]): string {
  const merged = new Map<number, number>();
  if (existingJson) {
    try {
      const parsed = JSON.parse(existingJson) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const uid = Number((item as { uid?: unknown }).uid);
          const count = Number((item as { count?: unknown }).count);
          if (Number.isSafeInteger(uid) && Number.isFinite(count) && count > 0) {
            merged.set(uid, (merged.get(uid) ?? 0) + count);
          }
        }
      }
    } catch {
      /* 旧行 JSON 损坏：用本次增量重建，不让一条坏数据卡住 flush */
    }
  }
  for (const { uid, count } of incoming) merged.set(uid, (merged.get(uid) ?? 0) + count);
  return JSON.stringify(
    [...merged.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, 10)
      .map(([uid, count]) => ({ uid, count })),
  );
}

export function flushDailyStats(): void {
  if (msgCounts.size === 0 && botReplyCounts.size === 0) {
    logger.debug('Daily stats flush skipped (empty)');
    return;
  }
  const db = getDb();
  const selectExisting = db.prepare('SELECT top_users FROM daily_stats WHERE chat_id = ? AND date = ?');
  const insertActive = db.prepare(
    'INSERT OR IGNORE INTO daily_stats_active_users (chat_id, date, uid) VALUES (?, ?, ?)',
  );
  const countActive = db.prepare(
    'SELECT COUNT(*) AS n FROM daily_stats_active_users WHERE chat_id = ? AND date = ?',
  );
  const upsert = db.prepare(`
    INSERT INTO daily_stats (chat_id, date, total_messages, active_users, bot_replies, top_users)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, date) DO UPDATE SET
      total_messages = total_messages + excluded.total_messages,
      active_users = excluded.active_users,
      bot_replies = bot_replies + excluded.bot_replies,
      top_users = excluded.top_users
  `);

  const run = db.transaction(() => {
    // 桶的日期就是落账日期 —— 不用 flush 时刻的“今天”。
    const dates = new Set<string>([...msgCounts.keys(), ...botReplyCounts.keys()]);
    for (const date of dates) {
      const chats = msgCounts.get(date);
      const replies = botReplyCounts.get(date);
      const chatIds = new Set<number>([...(chats?.keys() ?? []), ...(replies?.keys() ?? [])]);
      for (const chatId of chatIds) {
        const users = chats?.get(chatId);
        let total = 0;
        const incoming: DailyStatsTopUser[] = [];
        if (users) {
          for (const [uid, count] of users) {
            total += count;
            incoming.push({ uid, count });
            insertActive.run(chatId, date, uid);
          }
        }
        const botReplies = replies?.get(chatId) ?? 0;
        // 只有 bot 回复、没有用户消息的群(主动/idle/晚安/自我接话)也要写入，
        // 否则它们的 bot_replies 会被 clear 永久丢失(codex #3)。
        if (total === 0 && botReplies === 0) continue;
        const existing = selectExisting.get(chatId, date) as { top_users: string } | undefined;
        const topUsers = mergeTopUsers(existing?.top_users, incoming);
        const activeUsers = (countActive.get(chatId, date) as { n: number }).n;
        upsert.run(chatId, date, total, activeUsers, botReplies, topUsers);
      }
    }
  });
  run();

  msgCounts.clear();
  botReplyCounts.clear();
  logger.debug('Daily stats flushed');
}

export function getStats(chatId: number, days = 7): Array<{
  date: string; total_messages: number; active_users: number; bot_replies: number; top_users: Array<{ uid: number; count: number }>;
}> {
  const rows = getDb().prepare(
    'SELECT * FROM daily_stats WHERE chat_id = ? ORDER BY date DESC LIMIT ?',
  ).all(chatId, days) as Array<{
    date: string; total_messages: number; active_users: number; bot_replies: number; top_users: string;
  }>;
  return rows.map((r) => ({ ...r, top_users: JSON.parse(r.top_users) }));
}
