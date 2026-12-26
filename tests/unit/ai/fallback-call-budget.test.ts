import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S06：逻辑调用总预算 + attempt 预算 + hedge/fallback 胜出统计。
 *
 * 背景：per-attempt timeout 单独合理，但 3 跳 × 20s 会叠加成不可控尾延迟；
 * hedge 与 fallback 到底谁赢、loser 是否白烧 token，此前只有日志没有计数。
 */

const state = vi.hoisted(() => ({
  callModel: vi.fn(),
  incrCounter: vi.fn(),
  remaining: vi.fn(),
  cooling: vi.fn(),
  recordFailure: vi.fn(),
  env: {
    HEDGE_DELAY_MS: 0,
    AI_INFLIGHT_WAIT_MAX_SEC: 20,
    AI_MAX_INFLIGHT_PER_MODEL: 2,
    AI_CALL_DEADLINE_MS: 0,
    AI_MAX_ATTEMPTS_PER_CALL: 0,
  } as Record<string, unknown>,
  usage: { label: 'primary', backups: ['hedge', 'last'] as string[], timeout: 30_000 },
  inflight: new Map<string, number>(),
}));

vi.mock('../../../src/ai/provider.js', () => ({ callModel: state.callModel }));
vi.mock('../../../src/ai/labels.js', () => ({
  getUsage: () => state.usage,
  getLabel: (name: string) => ({ name, endpoint: 'http://test', apiKeys: ['k'], model: `${name}-model` }),
}));
vi.mock('../../../src/ai/cooldown.js', () => ({
  CooldownTracker: class {
    isCoolingDown = state.cooling;
    getRemainingSeconds = state.remaining;
    setCooldown = async (): Promise<void> => {};
    recordSuccess = async (): Promise<void> => {};
    recordFailure = state.recordFailure;
  },
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({
    incr: async (k: string) => {
      const n = (state.inflight.get(k) ?? 0) + 1;
      state.inflight.set(k, n);
      return n;
    },
    decr: async (k: string) => {
      const n = Math.max(0, (state.inflight.get(k) ?? 0) - 1);
      state.inflight.set(k, n);
      return n;
    },
    expire: async () => 1,
  }),
}));
vi.mock('../../../src/env.js', () => ({ env: () => state.env }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/ai/events.js', () => ({ emitLlmResult: vi.fn(), emitLlmError: vi.fn() }));
vi.mock('../../../src/ai/smart-group.js', () => ({
  smartGroupReorder: async (names: string[]) => names,
  recordSmartGroupResult: async (): Promise<void> => {},
  smartGroupAutoAssign: async () => [],
  isAutoAssignEnabled: () => false,
}));
vi.mock('../../../src/metrics/registry.js', () => ({
  incrCounter: state.incrCounter,
  observeHistogram: vi.fn(),
}));

import { callWithFallback } from '../../../src/ai/fallback.js';

const res = (label: string, content = 'ok') => ({
  content, model: `${label}-model`, label, latencyMs: 1,
  tokenUsage: { prompt: 1, completion: 1, total: 2 },
});
const base = {
  usage: 'reply',
  messages: [{ role: 'user' as const, content: 'hi' }],
  rejectEmpty: true,
  allowHedge: false,
};

/** 让 mock provider 尊重传入的 signal：abort 时 reject。 */
function hangingProvider(delayMs: number, content = 'ok') {
  state.callModel.mockImplementation((label: { name: string }, _messages: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(res(label.name, content)), delayMs);
      opts?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('provider aborted'));
      }, { once: true });
    }));
}

beforeEach(() => {
  state.callModel.mockReset();
  state.incrCounter.mockClear();
  state.remaining.mockReset().mockResolvedValue(0);
  state.cooling.mockReset().mockResolvedValue(false);
  state.recordFailure.mockReset().mockResolvedValue(false);
  state.env.HEDGE_DELAY_MS = 0;
  state.env.AI_INFLIGHT_WAIT_MAX_SEC = 20;
  state.env.AI_MAX_INFLIGHT_PER_MODEL = 2;
  state.env.AI_CALL_DEADLINE_MS = 0;
  state.env.AI_MAX_ATTEMPTS_PER_CALL = 0;
  state.usage.backups = ['hedge', 'last'];
  state.inflight.clear();
});
afterEach(() => { vi.useRealTimers(); });

describe('逻辑调用总 deadline', () => {
  it('到点中止整条调用并返回 AI_CALL_DEADLINE，不再尝试后续 backup', async () => {
    hangingProvider(500);
    const err = await callWithFallback({ ...base, totalTimeoutMs: 40 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'AI_CALL_DEADLINE' });
    expect(state.callModel).toHaveBeenCalledTimes(1);
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_call_budget_total', { usage: 'reply', outcome: 'deadline' },
    );
    // deadline abort 不是 provider 故障，不刷熔断失败计数
    expect(state.recordFailure).not.toHaveBeenCalled();
  });

  it('env 默认值也能启用（未显式传 totalTimeoutMs）', async () => {
    state.env.AI_CALL_DEADLINE_MS = 30;
    hangingProvider(500);
    const err = await callWithFallback(base).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'AI_CALL_DEADLINE' });
    expect(state.callModel).toHaveBeenCalledTimes(1);
  });

  it('in-flight 排队等待也受总 deadline 封顶，不会等满 20s', async () => {
    state.env.AI_MAX_INFLIGHT_PER_MODEL = 1;
    state.env.AI_INFLIGHT_WAIT_MAX_SEC = 20;
    state.env.HEDGE_DELAY_MS = 0;
    state.usage.backups = [];
    // 占满 primary 的唯一坑位：reply 链会进入排队顺延，旧行为最多等 20s。
    state.inflight.set('xxb:ai:inflight:primary-model', 1);
    state.callModel.mockResolvedValue(res('primary'));
    const t0 = Date.now();
    const err = await callWithFallback({ ...base, totalTimeoutMs: 120 }).catch((e: unknown) => e);
    const elapsed = Date.now() - t0;
    expect(err).toMatchObject({ code: 'AI_CALL_DEADLINE' });
    expect(state.callModel).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1500);
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_call_budget_total', { usage: 'reply', outcome: 'deadline' },
    );
  });
});

describe('attempt 预算', () => {
  it('maxAttempts=2：三跳全失败时只真实调用 2 次，并返回最后一个错误', async () => {
    state.callModel.mockImplementation(async (label: { name: string }) => {
      throw new Error(`fail-${label.name}`);
    });
    const err = await callWithFallback({ ...base, maxAttempts: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('fail-hedge');
    expect(state.callModel).toHaveBeenCalledTimes(2);
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_call_budget_total', { usage: 'reply', outcome: 'attempts' },
    );
  });

  it('maxAttempts=1 时自动禁用 hedge：慢 primary 不会双发', async () => {
    state.env.HEDGE_DELAY_MS = 5;
    state.usage.backups = ['hedge'];
    hangingProvider(40);
    const r = await callWithFallback({ ...base, allowHedge: true, maxAttempts: 1 });
    expect(r.content).toBe('ok');
    expect(state.callModel).toHaveBeenCalledTimes(1);
    expect(state.callModel.mock.calls[0]![0]).toMatchObject({ name: 'primary' });
  });

  it('fallback 胜出记 llm_fallback_winner_total', async () => {
    state.callModel.mockImplementation(async (label: { name: string }) => {
      if (label.name === 'primary') throw new Error('primary down');
      return res(label.name);
    });
    const r = await callWithFallback(base);
    expect(r.label).toBe('hedge');
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_fallback_winner_total', { usage: 'reply', attempt: 1 },
    );
  });
});

describe('hedge 胜出统计', () => {
  it('hedge 启动/胜出/败者丢弃都有计数', async () => {
    state.env.HEDGE_DELAY_MS = 5;
    state.usage.backups = ['hedge'];
    // primary 慢且忽略 abort 继续完成 → 既是 hedge 胜出，也是 loser 完成后被丢弃
    state.callModel.mockImplementation((label: { name: string }) => {
      if (label.name === 'primary') {
        return new Promise((resolve) => setTimeout(() => resolve(res('primary')), 80));
      }
      return new Promise((resolve) => setTimeout(() => resolve(res('hedge')), 2));
    });
    const r = await callWithFallback({ ...base, allowHedge: true });
    expect(r.label).toBe('hedge');
    expect(state.incrCounter).toHaveBeenCalledWith('llm_hedge_started_total', { usage: 'reply' });
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_hedge_winner_total', { usage: 'reply', winner: 'hedge' },
    );
    // 等慢 primary 跑完并计入 discarded
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_hedge_loser_discarded_total', { usage: 'reply' },
    );
  });

  it('primary 在 hedge 启动后先赢也记 winner=primary', async () => {
    state.env.HEDGE_DELAY_MS = 5;
    state.usage.backups = ['hedge'];
    state.callModel.mockImplementation((label: { name: string }) =>
      new Promise((resolve) => setTimeout(() => resolve(res(label.name)), label.name === 'primary' ? 25 : 100)));
    const r = await callWithFallback({ ...base, allowHedge: true });
    expect(r.label).toBe('primary');
    expect(state.incrCounter).toHaveBeenCalledWith(
      'llm_hedge_winner_total', { usage: 'reply', winner: 'primary' },
    );
  });
});
