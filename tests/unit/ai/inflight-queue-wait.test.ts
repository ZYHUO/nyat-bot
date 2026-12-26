import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * reply 链被在飞上限挡下时的排队顺延（机主 2026-11-17 要求）。
 *
 * 背景（生产实测）：用户回复被静默丢弃——usage=reply 的调用在第一轮被
 * 「每 model 在飞上限」挡下（skipped 的 coolingForSec 全是 0，不是冷却），
 * 而 reply 链不传 waitIfCooling，旧逻辑直接抛 AI_ALL_FAILED，回复就没了。
 * 在飞挡下 ≠ provider 故障：占坑的请求跑完就放，所以 reply / reply_tools
 * 链要排队等坑空出来，宁可晚几秒也不能丢；其他 usage（heart/gate 等
 * 延迟敏感链）保持原快速失败。
 *
 * mock 方式照 inflight-cap-behaviour.test.ts：假 Redis incr/decr Map +
 * mock provider/labels/cooldown/env/logger/events/metrics。
 */

const {
  callModelMock,
  isCoolingDownMock,
  remainingMock,
  incrCounterMock,
  setCooldownMock,
  recordFailureMock,
  recordSuccessMock,
  emitLlmErrorMock,
  emitLlmResultMock,
  recordSmartGroupResultMock,
  onIncrMock,
  inflight,
  envMock,
  usageMock,
} = vi.hoisted(() => ({
  callModelMock: vi.fn(),
  isCoolingDownMock: vi.fn(),
  remainingMock: vi.fn(),
  incrCounterMock: vi.fn(),
  setCooldownMock: vi.fn(),
  recordFailureMock: vi.fn(),
  recordSuccessMock: vi.fn(),
  emitLlmErrorMock: vi.fn(),
  emitLlmResultMock: vi.fn(),
  recordSmartGroupResultMock: vi.fn(),
  onIncrMock: vi.fn(),
  // 假的 Redis：只实现 incr/decr/expire，语义照真的来
  inflight: new Map<string, number>(),
  envMock: { HEDGE_DELAY_MS: 0, AI_MAX_INFLIGHT_PER_MODEL: 2, AI_INFLIGHT_WAIT_MAX_SEC: 20 },
  usageMock: { label: 'primary', backups: [] as string[], timeout: 30000 },
}));

vi.mock('../../../src/ai/provider.js', () => ({ callModel: callModelMock }));
vi.mock('../../../src/ai/labels.js', () => ({
  getLabel: vi.fn((name: string) => ({ name, endpoint: 'http://test', apiKeys: ['k'], model: `${name}-model` })),
  getUsage: vi.fn(() => usageMock),
}));
vi.mock('../../../src/ai/cooldown.js', () => ({
  CooldownTracker: class {
    isCoolingDown = isCoolingDownMock;
    setCooldown = setCooldownMock;
    recordSuccess = recordSuccessMock;
    recordFailure = recordFailureMock;
    getRemainingSeconds = remainingMock;
  },
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    incr: async (k: string) => { onIncrMock(k); const n = (inflight.get(k) ?? 0) + 1; inflight.set(k, n); return n; },
    decr: async (k: string) => { const n = Math.max(0, (inflight.get(k) ?? 0) - 1); inflight.set(k, n); return n; },
    expire: async () => 1,
  }),
}));
vi.mock('../../../src/env.js', () => ({ env: () => envMock }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/ai/events.js', () => ({ emitLlmResult: emitLlmResultMock, emitLlmError: emitLlmErrorMock }));
vi.mock('../../../src/ai/smart-group.js', () => ({
  smartGroupReorder: async (names: string[]) => names,
  recordSmartGroupResult: recordSmartGroupResultMock,
  smartGroupAutoAssign: async () => [],
  isAutoAssignEnabled: () => false,
}));
vi.mock('../../../src/metrics/registry.js', () => ({ incrCounter: incrCounterMock, observeHistogram: vi.fn() }));

import { callWithFallback } from '../../../src/ai/fallback.js';
import { AIError } from '../../../src/shared/errors.js';

const replyBase = { usage: 'reply', messages: [{ role: 'user' as const, content: 'hi' }], rejectEmpty: true };
const SLOT_KEY = 'xxb:ai:inflight:primary-model';
const interrupt = () => Object.assign(new Error('interrupt'), { name: 'TurnInterrupt' });

beforeEach(() => {
  callModelMock.mockReset();
  isCoolingDownMock.mockReset();
  remainingMock.mockReset();
  incrCounterMock.mockClear();
  setCooldownMock.mockReset();
  recordFailureMock.mockReset().mockResolvedValue(false);
  recordSuccessMock.mockReset().mockResolvedValue(undefined);
  emitLlmErrorMock.mockClear();
  emitLlmResultMock.mockClear();
  recordSmartGroupResultMock.mockClear();
  onIncrMock.mockReset();
  inflight.clear();
  envMock.AI_MAX_INFLIGHT_PER_MODEL = 2;
  envMock.AI_INFLIGHT_WAIT_MAX_SEC = 20;
  usageMock.backups = [];
  isCoolingDownMock.mockResolvedValue(false);
  remainingMock.mockResolvedValue(0);
});

describe('reply 链在飞排队顺延', () => {
  it('a. cap=1、usage=reply：并发第二个被挡下 → 排队等坑释放后成功（核心用例）', async () => {
    envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
    callModelMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { content: 'ok', latencyMs: 1 };
    });
    const holder = callWithFallback(replyBase);          // 占住唯一的坑 ~60ms
    await new Promise((r) => setTimeout(r, 5));
    const waiter = callWithFallback(replyBase);          // 第一轮被挡下 → 进排队顺延
    const [h, w] = await Promise.allSettled([holder, waiter]);
    expect(h.status).toBe('fulfilled');
    expect(w.status).toBe('fulfilled');                  // 没被丢弃，等到坑后成功
    expect((w as PromiseFulfilledResult<{ content: string }>).value.content).toBe('ok');
    expect(callModelMock).toHaveBeenCalledTimes(2);
    // 顺延救回要记账（outcome=ok），不然「加了排队」和「排队有用」看不出来
    expect(incrCounterMock).toHaveBeenCalledWith(
      'llm_inflight_wait_total', { usage: 'reply', outcome: 'ok' },
    );
    // 坑都放干净了，不泄漏
    expect(inflight.get(SLOT_KEY) ?? 0).toBe(0);
  });

  it('b. 坑被占满且永不释放、等待上限 0.3s → 等满后抛 AI_ALL_FAILED，从未发车', async () => {
    envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
    envMock.AI_INFLIGHT_WAIT_MAX_SEC = 0.3;
    inflight.set(SLOT_KEY, 1);                           // 别人的坑，本测试期间永不释放
    callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
    const t0 = Date.now();
    const err = await callWithFallback(replyBase).catch((e: unknown) => e);
    const elapsed = Date.now() - t0;
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: string }).code).toBe('AI_ALL_FAILED');
    expect(callModelMock).not.toHaveBeenCalled();
    expect(elapsed).toBeGreaterThanOrEqual(300);         // 真等了，不是立刻抛
    expect(incrCounterMock).toHaveBeenCalledWith(
      'llm_inflight_wait_total', { usage: 'reply', outcome: 'still_blocked' },
    );
  });

  it('c. 同样占满、等待上限给足，但 usage=heart → 立刻抛错（非 reply 链行为不变）', async () => {
    envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
    envMock.AI_INFLIGHT_WAIT_MAX_SEC = 5;
    inflight.set(SLOT_KEY, 1);
    callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
    const t0 = Date.now();
    await expect(callWithFallback({ ...replyBase, usage: 'heart' })).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(200);           // 没进排队，立刻失败
    expect(callModelMock).not.toHaveBeenCalled();
  });

  it('e. 排队后拿到空响应 → 只调用一次并以 AI_EMPTY 结束，不循环放大', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      inflight.set(SLOT_KEY, 1);
      setTimeout(() => inflight.delete(SLOT_KEY), 50);
      callModelMock.mockResolvedValue({ content: '', latencyMs: 1 });
      const pending = callWithFallback(replyBase).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      const error = await pending;
      expect((error as { code?: string }).code).toBe('AI_EMPTY');
      expect(callModelMock).toHaveBeenCalledTimes(1);
      expect(recordFailureMock).toHaveBeenCalledWith('primary-model', 'AI_EMPTY');
      expect(emitLlmErrorMock).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('f. 排队后主模型真实失败 → 记录冷却/熔断/指标并继续尝试健康 backup', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      usageMock.backups = ['backup'];
      inflight.set(SLOT_KEY, 1);
      inflight.set('xxb:ai:inflight:backup-model', 1);
      setTimeout(() => {
        inflight.delete(SLOT_KEY);
        inflight.delete('xxb:ai:inflight:backup-model');
      }, 50);
      callModelMock.mockImplementation(async (label: { name: string }) => {
        if (label.name === 'primary') throw new AIError('rate limited', 'primary', 'primary-model', 'AI_RATE_LIMIT');
        return { content: 'backup-ok', latencyMs: 1 };
      });
      const pending = callWithFallback(replyBase);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toMatchObject({ content: 'backup-ok' });
      expect(callModelMock.mock.calls.map(call => call[0].name)).toEqual(['primary', 'backup']);
      expect(setCooldownMock).toHaveBeenCalledWith('primary-model');
      expect(recordFailureMock).toHaveBeenCalledWith('primary-model', 'AI_RATE_LIMIT');
      expect(emitLlmErrorMock).toHaveBeenCalled();
      expect(recordSmartGroupResultMock).toHaveBeenCalledWith('primary', 0, false);
      expect(recordSmartGroupResultMock).toHaveBeenCalledWith('backup', 1, true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('g. 不足一秒的排队预算必须硬截止，不能越过 deadline 发车', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      envMock.AI_INFLIGHT_WAIT_MAX_SEC = 0.3;
      inflight.set(SLOT_KEY, 1);
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const pending = callWithFallback(replyBase).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300);
      const error = await pending;
      expect((error as { code?: string }).code).toBe('AI_ALL_FAILED');
      expect(callModelMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('h. 排队期间调用方取消 → AI_ABORTED，不能误报 provider 全灭', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      inflight.set(SLOT_KEY, 1);
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const controller = new AbortController();
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort(interrupt());
      await vi.advanceTimersByTimeAsync(1000);
      const error = await pending;
      expect((error as { code?: string }).code).toBe('AI_ABORTED');
      expect(callModelMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['TimeoutError', 'AbortError'])('h2. %s after queue expiry remains AI_ALL_FAILED, not caller cancellation', async (name) => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      envMock.AI_INFLIGHT_WAIT_MAX_SEC = 0.3;
      inflight.set(SLOT_KEY, 1);
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const controller = new AbortController();
      controller.abort(Object.assign(new Error(name), { name }));
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300);
      expect((await pending as { code?: string }).code).toBe('AI_ALL_FAILED');
      expect(callModelMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('i. 排队截止后不再发车：冷却检查耗时越过 deadline 也必须拒绝', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      envMock.AI_INFLIGHT_WAIT_MAX_SEC = 1.5;
      inflight.set(SLOT_KEY, 1);
      let cooldownChecks = 0;
      isCoolingDownMock.mockImplementation(async () => {
        cooldownChecks++;
        if (cooldownChecks === 2) {
          vi.advanceTimersByTime(600);
          inflight.delete(SLOT_KEY);
        }
        return false;
      });
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const pending = callWithFallback(replyBase).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      const error = await pending;
      expect((error as { code?: string }).code).toBe('AI_ALL_FAILED');
      expect(callModelMock).not.toHaveBeenCalled();
      expect(inflight.get(SLOT_KEY) ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('j. 排队期间冷却检查后取消 → AI_ABORTED，不能继续发车', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      inflight.set(SLOT_KEY, 1);
      const controller = new AbortController();
      let cooldownChecks = 0;
      isCoolingDownMock.mockImplementation(async () => {
        cooldownChecks++;
        if (cooldownChecks === 2) {
          inflight.delete(SLOT_KEY);
          controller.abort(interrupt());
        }
        return false;
      });
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(callModelMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('k. 排队期间拿到坑后取消 → 释放坑并抛 AI_ABORTED', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      inflight.set(SLOT_KEY, 1);
      setTimeout(() => inflight.delete(SLOT_KEY), 50);
      const controller = new AbortController();
      let incrCalls = 0;
      onIncrMock.mockImplementation(() => {
        incrCalls++;
        if (incrCalls === 2) controller.abort(interrupt());
      });
      callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(callModelMock).not.toHaveBeenCalled();
      expect(inflight.get(SLOT_KEY) ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('l. provider 在调用方取消后返回成功 → 仍抛 AI_ABORTED', async () => {
    vi.useFakeTimers();
    try {
      envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
      inflight.set(SLOT_KEY, 1);
      setTimeout(() => inflight.delete(SLOT_KEY), 50);
      const controller = new AbortController();
      callModelMock.mockImplementation(async () => {
        controller.abort(interrupt());
        return { content: 'ok', latencyMs: 1 };
      });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(callModelMock).toHaveBeenCalledOnce();
      expect(inflight.get(SLOT_KEY) ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('m. cooling-retry provider attempt 中调用方取消 → 立即 AI_ABORTED，不记 provider 失败', async () => {
    vi.useFakeTimers();
    try {
      isCoolingDownMock.mockResolvedValueOnce(true).mockResolvedValue(false);
      remainingMock.mockResolvedValue(1);
      const controller = new AbortController();
      callModelMock.mockImplementation(async () => {
        controller.abort(interrupt());
        return { content: 'ok', latencyMs: 1 };
      });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal, waitIfCooling: true })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(3000);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(callModelMock).toHaveBeenCalledOnce();
      expect(recordFailureMock).not.toHaveBeenCalled();
      expect(inflight.get(SLOT_KEY) ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('n. initial sequential provider 在调用方取消后返回成功 → AI_ABORTED，不记成功指标', async () => {
    const controller = new AbortController();
    callModelMock.mockImplementation(async () => {
      controller.abort(interrupt());
      return { content: 'late-ok', latencyMs: 1 };
    });
    const error = await callWithFallback({ ...replyBase, signal: controller.signal }).catch((value: unknown) => value);
    expect((error as { code?: string }).code).toBe('AI_ABORTED');
    expect(emitLlmResultMock).toHaveBeenCalledOnce();
    expect(emitLlmResultMock).toHaveBeenCalledWith('reply', expect.objectContaining({ content: 'late-ok' }), undefined, 'discarded');
    expect(recordSmartGroupResultMock).not.toHaveBeenCalled();
  });

  it('o. hedged provider 在调用方取消后返回成功 → AI_ABORTED，不记成功指标', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 10;
      usageMock.backups = ['backup'];
      const controller = new AbortController();
      callModelMock.mockImplementation(async () => {
        controller.abort(interrupt());
        return { content: 'late-ok', latencyMs: 1 };
      });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(emitLlmResultMock).toHaveBeenCalledOnce();
      expect(emitLlmResultMock).toHaveBeenCalledWith('reply', expect.objectContaining({ content: 'late-ok' }), undefined, 'discarded');
    } finally {
      vi.useRealTimers();
    }
  });

  it('p. hedged 双跳被调用方取消 → 不把 TurnInterrupt 记成 provider 失败', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 10;
      usageMock.backups = ['backup'];
      const controller = new AbortController();
      let rejectPrimary!: (reason: unknown) => void;
      let rejectBackup!: (reason: unknown) => void;
      const primary = new Promise<{ content: string; latencyMs: number }>((_resolve, reject) => { rejectPrimary = reject; });
      const backup = new Promise<{ content: string; latencyMs: number }>((_resolve, reject) => { rejectBackup = reject; });
      callModelMock.mockImplementation((label: { name: string }) => label.name === 'primary' ? primary : backup);
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20);
      controller.abort(interrupt());
      rejectPrimary(interrupt());
      rejectBackup(interrupt());
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(recordFailureMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('q. recordSuccess 等待期间调用方取消 → AI_ABORTED，不发成功指标', async () => {
    const controller = new AbortController();
    callModelMock.mockResolvedValue({ content: 'late-ok', latencyMs: 1 });
    recordSuccessMock.mockImplementation(async () => { controller.abort(interrupt()); });
    const error = await callWithFallback({ ...replyBase, signal: controller.signal }).catch((value: unknown) => value);
    expect((error as { code?: string }).code).toBe('AI_ABORTED');
    expect(emitLlmResultMock).toHaveBeenCalledOnce();
    expect(emitLlmResultMock).toHaveBeenCalledWith('reply', expect.objectContaining({ content: 'late-ok' }), undefined, 'discarded');
    expect(recordSmartGroupResultMock).not.toHaveBeenCalled();
  });

  it('r. hedged recordSuccess 等待期间调用方取消 → AI_ABORTED，不发成功指标', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 10;
      usageMock.backups = ['backup'];
      const controller = new AbortController();
      callModelMock.mockResolvedValue({ content: 'late-ok', latencyMs: 1, label: 'primary', model: 'primary-model' });
      recordSuccessMock.mockImplementation(async () => { controller.abort(interrupt()); });
      const pending = callWithFallback({ ...replyBase, signal: controller.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(recordSuccessMock).toHaveBeenCalled();
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
      expect(emitLlmResultMock).toHaveBeenCalledOnce();
      expect(emitLlmResultMock).toHaveBeenCalledWith('reply', expect.objectContaining({ content: 'late-ok' }), undefined, 'discarded');
    } finally {
      vi.useRealTimers();
    }
  });

  it('s. primary 在 hedge 延迟前因调用方取消拒绝 → 立即 AI_ABORTED', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 60_000;
      usageMock.backups = ['backup'];
      const controller = new AbortController();
      callModelMock.mockImplementation(async () => {
        controller.abort(interrupt());
        throw interrupt();
      });
      let settled = false;
      const pending = callWithFallback({ ...replyBase, signal: controller.signal })
        .catch((error: unknown) => error)
        .finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect((await pending as { code?: string }).code).toBe('AI_ABORTED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('t. same-turn hedge fulfillments account both providers exactly once', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 1;
      usageMock.backups = ['backup'];
      let resolvePrimary!: (value: unknown) => void;
      let resolveBackup!: (value: unknown) => void;
      callModelMock.mockImplementation((label: { name: string }) => new Promise(resolve => {
        if (label.name === 'primary') resolvePrimary = resolve;
        else resolveBackup = resolve;
      }));
      const pending = callWithFallback(replyBase);
      await vi.advanceTimersByTimeAsync(10);
      resolvePrimary({ content: 'primary-ok', latencyMs: 1, label: 'primary', model: 'primary-model',
        tokenUsage: { prompt: 1, completion: 1, total: 2 } });
      resolveBackup({ content: 'backup-ok', latencyMs: 1, label: 'backup', model: 'backup-model',
        tokenUsage: { prompt: 1, completion: 1, total: 2 } });
      await pending;
      expect(emitLlmResultMock).toHaveBeenCalledTimes(2);
      expect(emitLlmResultMock.mock.calls.map(call => call[3])).toEqual(['ok', 'discarded']);
      expect(emitLlmResultMock.mock.calls.map(call => call[1].label).sort()).toEqual(['backup', 'primary']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('u. duplicate backup labels do not issue a second provider request', async () => {
    vi.useFakeTimers();
    try {
      envMock.HEDGE_DELAY_MS = 1;
      usageMock.backups = ['primary'];
      const resolvers: Array<(value: unknown) => void> = [];
      callModelMock.mockImplementation(() => new Promise(resolve => { resolvers.push(resolve); }));
      const pending = callWithFallback(replyBase);
      await vi.advanceTimersByTimeAsync(10);
      for (const resolve of resolvers) resolve({ content: 'primary-ok', latencyMs: 1, label: 'primary', model: 'primary-model',
        tokenUsage: { prompt: 1, completion: 1, total: 2 } });
      await pending;
      expect(callModelMock).toHaveBeenCalledOnce();
      expect(emitLlmResultMock).toHaveBeenCalledOnce();
      expect(emitLlmResultMock.mock.calls[0]?.[3]).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('d. usage=reply 但 AI_INFLIGHT_WAIT_MAX_SEC=0 → 立刻抛错（关掉顺延 = 旧行为）', async () => {
    envMock.AI_MAX_INFLIGHT_PER_MODEL = 1;
    envMock.AI_INFLIGHT_WAIT_MAX_SEC = 0;
    inflight.set(SLOT_KEY, 1);
    callModelMock.mockResolvedValue({ content: 'ok', latencyMs: 1 });
    const t0 = Date.now();
    await expect(callWithFallback(replyBase)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(callModelMock).not.toHaveBeenCalled();
  });
});
