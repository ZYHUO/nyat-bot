import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let testDb: Database.Database;
vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => testDb }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { recordMessage, recordBotReply, flushDailyStats } = await import('../../../src/tracking/stats.js');

function loadMigrations(db: Database.Database): void {
  for (const name of ['0013_daily_stats.sql', '0140_daily_stats_active_users.sql']) {
    db.exec(readFileSync(resolve(process.cwd(), 'migrations', name), 'utf-8'));
  }
}

// 北京时间 2026-12-25 23:59 = UTC 2026-12-25T15:59Z
const BJ_DEC25_2359 = new Date('2026-12-25T15:59:00.000Z');
// 北京时间 2026-12-26 00:03 = UTC 2026-12-25T16:03Z（同一个 UTC 日，不同的北京日）
const BJ_DEC26_0003 = new Date('2026-12-25T16:03:00.000Z');
// 北京时间 2026-12-25 00:10 = UTC 2026-12-24T16:10Z
const BJ_DEC25_0010 = new Date('2026-12-24T16:10:00.000Z');

interface DailyRow {
  chat_id: number;
  date: string;
  total_messages: number;
  active_users: number;
  bot_replies: number;
  top_users: string;
}

function rows(): DailyRow[] {
  return testDb.prepare('SELECT * FROM daily_stats ORDER BY chat_id, date').all() as DailyRow[];
}

beforeEach(() => {
  testDb = new Database(':memory:');
  loadMigrations(testDb);
  flushDailyStats(); // 清掉上一个测试可能残留的内存桶
});

afterEach(() => {
  flushDailyStats();
  testDb.close();
});

describe('daily_stats timezone bucketing', () => {
  it('buckets by Beijing date even when UTC date is shared or different', () => {
    recordMessage(-100, 1, BJ_DEC25_2359);
    recordMessage(-100, 2, BJ_DEC25_0010);
    recordMessage(-100, 1, BJ_DEC26_0003);

    flushDailyStats();

    const byDate = new Map(rows().map((r) => [r.date, r]));
    expect([...byDate.keys()].sort()).toEqual(['2026-12-25', '2026-12-26']);
    expect(byDate.get('2026-12-25')).toMatchObject({ total_messages: 2, active_users: 2 });
    expect(byDate.get('2026-12-26')).toMatchObject({ total_messages: 1, active_users: 1 });
  });

  it('flushes each date bucket with its own date instead of flush-day', () => {
    recordMessage(-100, 1, BJ_DEC25_2359);
    recordMessage(-100, 2, BJ_DEC26_0003);
    // 跨越北京午夜之后才 flush：两个桶必须分别落账，不能合并成 flush 当天。
    flushDailyStats();

    expect(rows().map((r) => [r.date, r.total_messages])).toEqual([
      ['2026-12-25', 1],
      ['2026-12-26', 1],
    ]);
  });

  it('does not double-count bot replies as user messages', () => {
    recordMessage(-100, 7, BJ_DEC25_2359);
    recordBotReply(-100, BJ_DEC25_2359);
    flushDailyStats();

    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ total_messages: 1, bot_replies: 1, active_users: 1 });
  });

  it('writes a bot-only group instead of dropping its replies', () => {
    recordBotReply(-200, BJ_DEC25_2359);
    flushDailyStats();

    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      chat_id: -200, date: '2026-12-25', total_messages: 0, active_users: 0, bot_replies: 1, top_users: '[]',
    });
  });
});

describe('daily_stats merge semantics across flushes', () => {
  it('merges top_users instead of overwriting previous counts', () => {
    recordMessage(-100, 1, BJ_DEC25_2359);
    recordMessage(-100, 1, BJ_DEC25_2359);
    recordMessage(-100, 2, BJ_DEC25_2359);
    flushDailyStats();

    recordMessage(-100, 1, BJ_DEC25_2359);
    recordMessage(-100, 3, BJ_DEC25_2359);
    for (let i = 0; i < 5; i++) recordMessage(-100, 3, BJ_DEC25_2359);
    flushDailyStats();

    const row = rows()[0]!;
    expect(row.total_messages).toBe(10);
    expect(row.active_users).toBe(3);
    expect(JSON.parse(row.top_users)).toEqual([
      { uid: 3, count: 6 },
      { uid: 1, count: 3 },
      { uid: 2, count: 1 },
    ]);
  });

  it('computes active_users as a true union across flushes, not MAX', () => {
    for (const uid of [1, 2, 3]) recordMessage(-100, uid, BJ_DEC25_2359);
    flushDailyStats();
    for (const uid of [3, 4, 5, 6]) recordMessage(-100, uid, BJ_DEC25_2359);
    flushDailyStats();

    expect(rows()[0]!.active_users).toBe(6);
    const persisted = testDb
      .prepare('SELECT COUNT(*) AS n FROM daily_stats_active_users WHERE chat_id = ? AND date = ?')
      .get(-100, '2026-12-25') as { n: number };
    expect(persisted.n).toBe(6);
  });

  it('is a no-op when there is nothing pending', () => {
    flushDailyStats();
    expect(rows()).toEqual([]);
  });
});
