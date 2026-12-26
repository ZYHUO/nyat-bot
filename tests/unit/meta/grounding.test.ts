/**
 * grounding.ts — 启发式触发 / 脱敏 / Redis 存取 / 无证据丢弃 / 限流。
 * Redis 手 mock（Map -backed），typed search / callWithFallback mock。
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSearchOutcome } from '../../../src/pipeline/tools/search.js';

// env flags per-test mutable
const envState = { GROUNDING_ENABLED: true, GROUNDING_USAGE: 'judge' };
vi.mock('../../../src/env.js', () => ({ env: () => envState }));

// Hand-mocked Redis (Map-backed strings + counters)
const store = new Map<string, string>();
const counters = new Map<string, number>();
const redisMock = {
  incr: vi.fn(async (key: string) => {
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return n;
  }),
  expire: vi.fn(async () => 1),
  set: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
    return 'OK';
  }),
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
};
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => redisMock }));

const executeSearch = vi.fn();
vi.mock('../../../src/pipeline/tools/search.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/pipeline/tools/search.js')>(),
  executeSearchDetailed: (...args: unknown[]) => executeSearch(...args),
}));

const callWithFallback = vi.fn();
vi.mock('../../../src/ai/fallback.js', () => ({
  callWithFallback: (...args: unknown[]) => callWithFallback(...args),
}));

import {
  looksFactualQuestion,
  maybeStartGrounding,
  sanitizeForGrounding,
  takeGrounding,
  takeGroundingBlock,
} from '../../../src/meta/grounding.js';

const EVIDENCE: WebSearchOutcome = {
  status: 'ok', provider: 'DDG-Lite',
  results: [{ title: '政策公告', snippet: '该政策已于上月发布。', url: 'https://example.org/policy' }],
  attempts: [{ provider: 'DDG-Lite', status: 'success' }],
};

describe('looksFactualQuestion heuristic', () => {
  it('accepts question with ？', () => {
    expect(looksFactualQuestion('最新的 iPhone 什么时候发布？')).toBe(true);
  });

  it('accepts question-word text without question mark', () => {
    expect(looksFactualQuestion('2024年诺贝尔物理学奖颁给了谁')).toBe(true);
    expect(looksFactualQuestion('你知道上个月新能源车卖了多少台')).toBe(true);
    expect(looksFactualQuestion('网上说的那个新政策是不是真的有')).toBe(true);
  });

  it('rejects short pings even with question mark', () => {
    expect(looksFactualQuestion('真的吗？')).toBe(false);
    expect(looksFactualQuestion('在吗')).toBe(false);
    expect(looksFactualQuestion('谁？')).toBe(false);
  });

  it('rejects casual chat without question words', () => {
    expect(looksFactualQuestion('哈哈哈哈我们今天出去玩吧喵')).toBe(false);
    expect(looksFactualQuestion('好困啊先去睡了一会儿再聊')).toBe(false);
  });

  it('rejects empty / blank text', () => {
    expect(looksFactualQuestion('')).toBe(false);
    expect(looksFactualQuestion('   ')).toBe(false);
  });
});

describe('sanitizeForGrounding', () => {
  it('strips @mentions and uid traces, keeps factual core', () => {
    const out = sanitizeForGrounding('@example_owner 听说 uid:1000000001 说的那个什么新政策是真的吗');
    expect(out).not.toContain('@');
    expect(out).not.toContain('Zh_Taiwan');
    expect(out).not.toContain('1000000001');
    expect(out).not.toMatch(/uid/i);
    expect(out).toContain('什么新政策是真的吗');
  });

  it('maps uid= form to 某人', () => {
    const out = sanitizeForGrounding('uid=123456 刚才说现在汇率多少了');
    expect(out).not.toContain('123456');
    expect(out).toContain('某人');
    expect(out).toContain('汇率多少');
  });

  it('strips bracket timestamps', () => {
    const out = sanitizeForGrounding('[12:30] 谁说今天全市停课了？[2024-01-01 12:00]');
    expect(out).not.toContain('[12:30]');
    expect(out).not.toContain('2024-01-01');
    expect(out).toContain('谁说今天全市停课了？');
  });
});

describe('maybeStartGrounding / takeGrounding', () => {
  it('does not export a DM or identifying group question to search or summarization', async () => {
    vi.clearAllMocks();
    await maybeStartGrounding({ chatId: 101, messageId: 42, text: '最新的 iPhone 什么时候发布？' });
    await maybeStartGrounding({ chatId: -100, messageId: 43, text: '我的邮箱 private@example.org 是不是泄露了？' });
    await maybeStartGrounding({ chatId: -100, messageId: 44, text: '保密：刚才私聊内容是什么？' });
    expect(executeSearch).not.toHaveBeenCalled();
    expect(callWithFallback).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    store.clear();
    counters.clear();
    vi.clearAllMocks();
    envState.GROUNDING_ENABLED = true;
    executeSearch.mockResolvedValue(EVIDENCE);
    callWithFallback.mockResolvedValue({ content: '是的，该新政策确有其事，上月已发布。' });
  });

  it('stores digest and takeGrounding reads+deletes it (one-shot)', async () => {
    await maybeStartGrounding({ chatId: -100, messageId: 42, text: '最新的 iPhone 什么时候发布？' });

    expect(executeSearch).toHaveBeenCalledTimes(1);
    expect(callWithFallback).toHaveBeenCalledTimes(1);
    expect(callWithFallback.mock.calls[0]?.[0]).toMatchObject({ usage: 'judge', maxTokens: 300 });

    const digest = await takeGrounding(-100, 42);
    expect(digest).toBe('是的，该新政策确有其事，上月已发布。');
    // one-shot: second take returns null
    expect(await takeGrounding(-100, 42)).toBeNull();
    // 键已删（2026-09-22 撤销轮询后 pending 标记也一并移除，清理只剩 del digest）
    expect(store.has('xxb:grounding:-100:42')).toBe(false);
  });

  it('searches with the sanitized query (no @/uid leakage)', async () => {
    await maybeStartGrounding({
      chatId: -100,
      messageId: 7,
      text: '@小明 听说 uid:998877 讲那个什么补贴是真的吗',
    });
    const q = executeSearch.mock.calls[0]?.[0] as string;
    expect(q).not.toContain('@');
    expect(q).not.toContain('小明'); // 整个 @mention 被剥掉
    expect(q).not.toContain('998877');
    expect(q).toContain('什么补贴是真的吗');
  });

  it.each(['empty', 'unavailable'] as const)('never summarizes or stores %s outcomes, even with stray text/results', async (status) => {
    executeSearch.mockResolvedValue({ ...EVIDENCE, status, answer: '搜索不可用：blocked。' });
    await maybeStartGrounding({ chatId: -100, messageId: 8, text: '某地昨天是不是地震了？' });
    expect(callWithFallback).not.toHaveBeenCalled();
    expect(await takeGrounding(-100, 8)).toBeNull();
  });

  it('requires source rows even for an ok status', async () => {
    executeSearch.mockResolvedValue({ ...EVIDENCE, results: [], answer: '没有引用的答案不是证据' });
    await maybeStartGrounding({ chatId: -100, messageId: 9, text: '某地昨天是不是又地震了？' });
    expect(callWithFallback).not.toHaveBeenCalled();
    expect(await takeGrounding(-100, 9)).toBeNull();
  });

  it('keeps a host-written partial-search warning outside the LLM digest', async () => {
    executeSearch.mockResolvedValue({ ...EVIDENCE, attempts: [
      { provider: 'SearxNG', status: 'failed', code: 'timeout' }, ...EVIDENCE.attempts,
    ] });
    await maybeStartGrounding({ chatId: -100, messageId: 9, text: '这次发布的新政策是什么？' });
    const digest = await takeGrounding(-100, 9);
    expect(digest).toContain('部分搜索来源未能完成查询');
    expect(digest).toContain('未作独立事实核验');
    expect(digest).toContain('该新政策确有其事');
    expect(JSON.stringify(callWithFallback.mock.calls[0])).toContain('https://example.org/policy');
    expect(JSON.stringify(callWithFallback.mock.calls[0])).not.toContain('timeout');
  });

  it('stores nothing when LLM returns empty digest', async () => {
    callWithFallback.mockResolvedValue({ content: '  ' });
    await maybeStartGrounding({ chatId: -100, messageId: 10, text: '今年的假期安排出来了吗？' });
    expect(await takeGrounding(-100, 10)).toBeNull();
  });

  it('rate-limits to 3 runs per chat per window', async () => {
    const text = '最新的 iPhone 什么时候发布？';
    for (let i = 1; i <= 5; i++) {
      await maybeStartGrounding({ chatId: -200, messageId: i, text });
    }
    expect(executeSearch).toHaveBeenCalledTimes(3);
    // 前 3 次有 digest，后 2 次没有
    expect(await takeGrounding(-200, 3)).not.toBeNull();
    expect(await takeGrounding(-200, 4)).toBeNull();
  });

  it('does nothing when GROUNDING_ENABLED is off', async () => {
    envState.GROUNDING_ENABLED = false;
    await maybeStartGrounding({ chatId: -100, messageId: 42, text: '最新的 iPhone 什么时候发布？' });
    expect(redisMock.incr).not.toHaveBeenCalled();
    expect(executeSearch).not.toHaveBeenCalled();
    expect(await takeGrounding(-100, 42)).toBeNull();
  });

  it('skips messages that fail the heuristic or sanitize to nothing', async () => {
    await maybeStartGrounding({ chatId: -100, messageId: 1, text: '哈哈哈哈我们今天出去玩吧喵' });
    // 脱敏后过短：@mention + uid 剥完只剩「谁？」
    await maybeStartGrounding({ chatId: -100, messageId: 2, text: '@abcdefg 谁 uid:12345？' });
    expect(executeSearch).not.toHaveBeenCalled();
    expect(redisMock.incr).not.toHaveBeenCalled();
  });

  it('never throws when redis/search blow up (fail-soft)', async () => {
    redisMock.incr.mockRejectedValueOnce(new Error('redis down'));
    await expect(
      maybeStartGrounding({ chatId: -100, messageId: 3, text: '最新的 iPhone 什么时候发布？' }),
    ).resolves.toBeUndefined();

    executeSearch.mockRejectedValueOnce(new Error('search boom'));
    await expect(
      maybeStartGrounding({ chatId: -100, messageId: 4, text: '最新的 iPhone 什么时候发布？' }),
    ).resolves.toBeUndefined();
    expect(await takeGrounding(-100, 4)).toBeNull();
    // 失败路径不写 digest，也不留 pending 标记（已移除）
    expect(store.has('xxb:grounding:-100:4')).toBe(false);
    expect([...store.keys()].some((k) => k.includes(':pending:'))).toBe(false);
  });
});

// 2026-09-22 段⑤整治：executor 侧短轮询已撤销。这里锁死"单次 take、拿不到就没有"
// —— 任何等待都必须有上界（这里是 0），否则 6s 轮询会悄悄回来。
describe('takeGroundingBlock（executor 拾取：单次 take，不轮询）', () => {
  beforeEach(() => {
    store.clear();
    counters.clear();
    vi.clearAllMocks();
    envState.GROUNDING_ENABLED = true;
    executeSearch.mockResolvedValue(EVIDENCE);
    callWithFallback.mockResolvedValue({ content: '是的，该新政策确有其事，上月已发布。' });
  });

  it('digest 已就绪 → 渲染成 prompt 块（有 digest 仍能注入）', async () => {
    store.set('xxb:grounding:-100:55', '要点：确有此事。');
    const block = await takeGroundingBlock({ chatId: -100, messageId: 55, taskId: 'task-1' });
    expect(block).toContain('## 联网核查参考（已脱敏，可能不准）');
    expect(block).toContain('要点：确有此事。');
    expect(block).toContain('别提「根据搜索结果」');
    // 一次性：take 即删，第二次拿不到了
    expect(await takeGroundingBlock({ chatId: -100, messageId: 55, taskId: 'task-1' })).toBe('');
  });

  it('digest 没到 → 空串，且**不轮询**（推进 10s 也只读一次 Redis）', async () => {
    vi.useFakeTimers();
    try {
      const p = takeGroundingBlock({ chatId: -100, messageId: 77, taskId: 'task-2' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await p).toBe('');
      expect(redisMock.get).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flag 关 → 空串，不碰 Redis', async () => {
    envState.GROUNDING_ENABLED = false;
    store.set('xxb:grounding:-100:55', '本不该被读到');
    expect(await takeGroundingBlock({ chatId: -100, messageId: 55 })).toBe('');
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('无锚点/非法 messageId → 空串', async () => {
    store.set('xxb:grounding:-100:55', '要点');
    expect(await takeGroundingBlock({ chatId: -100, messageId: undefined })).toBe('');
    expect(await takeGroundingBlock({ chatId: -100, messageId: 0 })).toBe('');
    expect(await takeGroundingBlock({ chatId: -100, messageId: -3 })).toBe('');
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('Redis 炸了 → 空串（fail-soft，绝不抛进主链路）', async () => {
    redisMock.get.mockRejectedValueOnce(new Error('redis down'));
    await expect(takeGroundingBlock({ chatId: -100, messageId: 55 })).resolves.toBe('');
  });

  it('executor 侧不再引用 isGroundingPending（轮询门已移除，防回归）', async () => {
    const src = readFileSync('src/subagent/prompt-inputs.ts', 'utf8');
    expect(src).not.toContain('isGroundingPending');
    expect(src).not.toContain('setTimeout');
  });
});
