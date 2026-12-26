import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIError } from '../../../src/shared/errors.js';
import type { AILabel } from '../../../src/ai/types.js';

const callModelMock = vi.fn();
const labels: Record<string, AILabel> = {
  sfplanfast: {
    name: 'sfplanfast',
    endpoint: 'https://api.stepfun.com/step_plan/v1',
    apiKeys: ['key-step'],
    model: 'step-3.5-flash',
    apiFormat: 'openai',
    stream: false,
    timeout: 10000,
    maxTokens: 1000,
  },
  sfplan: {
    name: 'sfplan',
    endpoint: 'https://api.stepfun.com/step_plan/v1',
    apiKeys: ['key-step'],
    model: 'step-5',
    apiFormat: 'openai',
    stream: false,
    timeout: 10000,
    maxTokens: 1000,
  },
  provider_b_reply: {
    name: 'provider_b_reply',
    endpoint: 'https://example-provider.ai/v1',
    apiKeys: ['key-example-provider'],
    model: 'deepseek-v4.1-flash-1214',
    apiFormat: 'openai',
    stream: false,
    timeout: 10000,
    maxTokens: 1000,
  },
};

vi.mock('../../../src/ai/provider.js', () => ({
  callModel: (...args: unknown[]) => callModelMock(...args),
}));
vi.mock('../../../src/ai/labels.js', () => ({
  getUsage: () => ({
    label: 'sfplanfast',
    backups: ['sfplan', 'provider_b_reply'],
    timeout: 10000,
    maxTokens: 1000,
    temperature: 0,
    jsonMode: false,
  }),
  getLabel: (name: string) => labels[name],
}));
vi.mock('../../../src/ai/cooldown.js', () => ({
  CooldownTracker: class {
    async isCoolingDown() { return false; }
    async getRemainingSeconds() { return 0; }
    async recordFailure() { return false; }
    async recordSuccess() {}
    async setCooldown() {}
  },
}));
vi.mock('../../../src/ai/events.js', () => ({
  emitLlmResult: vi.fn(),
  emitLlmError: vi.fn(),
}));
vi.mock('../../../src/ai/smart-group.js', () => ({
  smartGroupReorder: (names: string[]) => names,
  recordSmartGroupResult: vi.fn(),
  smartGroupAutoAssign: (names: string[]) => names,
  isAutoAssignEnabled: () => false,
}));
vi.mock('../../../src/ai/workload.js', () => ({
  acquireAiLease: async () => ({ release: async () => {} }),
  getAiWorkload: () => 'foreground',
}));
vi.mock('../../../src/db/redis.js', () => ({
  getRedis: () => ({}),
}));
vi.mock('../../../src/metrics/registry.js', () => ({
  incrCounter: vi.fn(),
}));
vi.mock('../../../src/env.js', () => ({
  env: () => ({
    AI_CALL_DEADLINE_MS: 60000,
    AI_MAX_ATTEMPTS_PER_CALL: 4,
    AI_MAX_INFLIGHT_PER_MODEL: 4,
    AI_INFLIGHT_WAIT_MAX_SEC: 0,
  }),
}));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

const { callWithFallback } = await import('../../../src/ai/fallback.js');

beforeEach(() => {
  callModelMock.mockReset();
});

describe('fallback concurrency bucket skipping', () => {
  it('skips another label sharing the same saturated (endpoint, apiKey) bucket', async () => {
    callModelMock.mockImplementation(async (label: AILabel) => {
      if (label.name === 'sfplanfast') {
        throw new AIError('AI account concurrency queue timed out', 'concurrency', 'unknown', 'AI_CONCURRENCY_BUSY');
      }
      if (label.name === 'sfplan') {
        throw new Error('should not call sfplan on saturated bucket');
      }
      return {
        content: 'ok-from-example-provider',
        model: label.model,
        label: label.name,
        latencyMs: 120,
        tokenUsage: { prompt: 1, completion: 1, total: 2 },
      };
    });

    const result = await callWithFallback({
      usage: 'judge',
      messages: [{ role: 'user', content: 'ping' }],
      allowHedge: false,
    });

    expect(result.label).toBe('provider_b_reply');
    expect(result.content).toBe('ok-from-example-provider');
    expect(callModelMock.mock.calls.map((c) => (c[0] as AILabel).name)).toEqual([
      'sfplanfast',
      'provider_b_reply',
    ]);
  });
});
