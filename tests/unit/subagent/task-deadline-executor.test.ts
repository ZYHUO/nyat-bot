/**
 * S03 executor 接线测试：deadline 真的传进 callWithFallback、到点真的降级、
 * failsafe 真的按 chat/task 分型，而不是只测纯函数。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchTask } from '../../../src/meta/types.js';
import type { CodeActCapabilities } from '../../../src/sandbox/codeact/capabilities.js';

const f = vi.hoisted(() => ({
  db: null as unknown,
  sends: vi.fn(), detailed: vi.fn(), llm: vi.fn(), isolated: vi.fn(),
  persist: vi.fn(async () => {}), callbacks: vi.fn(async () => {}), putTask: vi.fn(),
  checkpoint: vi.fn(async () => 'xxb:agent:checkpoint:synthetic-task'),
  resume: vi.fn(async () => {}),
  loadCheckpoint: vi.fn(async () => null),
  answered: vi.fn(async () => {}), answeredTimestamps: vi.fn(async () => [] as number[]),
  contextWrite: vi.fn(), finalEvidence: vi.fn(), createDebt: vi.fn(),
  incrCounter: vi.fn(), observeHistogram: vi.fn(),
  cfg: {
    CODEACT_BANNED_WORDS: [] as string[], AGENT_TASK_SEND_BUDGET: 6, AGENT_LOOP_ENABLED: false,
    AGENT_MAX_SEGMENTS: 4, CODEACT_USAGE: 'test', MEMORY_SENSITIVE_CHAT_IDS: [] as number[],
    ONEBOT_MEDIA_ENABLED: false, CONTEXT_MAX_LENGTH: 100, BOT_TOKEN: '12345:synthetic',
    META_PENDING_INTENT_ENABLED: false, BACKGROUND_PUBLICATION_ENABLED: false,
    PROACTIVE_HOURLY_MAX_PER_CHAT: 2, MASTER_UID: 20, CODEACT_TIMEOUT_MS: 5000,
    TASK_PROGRESS_ENABLED: false,
    CODEACT_DEADLINE_ENABLED: false, CODEACT_FIRST_ACK_DEADLINE_MS: 1000,
    CODEACT_TURN_DEADLINE_MS: 30_000, CODEACT_TASK_DEADLINE_MS: 180_000,
    CODEACT_TIMEOUT_RECOVERY_ENABLED: false, CODEACT_TIMEOUT_RECOVERY_MAX: 1,
  },
}));

vi.mock('../../../src/env.js', () => ({ env: () => f.cfg }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => ({
  get: vi.fn(async () => null), set: vi.fn(async () => 'OK'),
  lrange: vi.fn(async () => []), zadd: vi.fn(async () => 1),
  hget: vi.fn(async () => null), hsetnx: vi.fn(async () => 1), eval: vi.fn(async () => 1),
  del: vi.fn(async () => 1), expire: vi.fn(async () => 1),
}) }));
vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => { throw new Error('unexpected DB access'); } }));
vi.mock('../../../src/platform/onebot-assignment-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/platform/onebot-assignment-store.js')>(),
  assertOneBotAssignmentTask: vi.fn(() => null),
}));
vi.mock('../../../src/tracking/sleep.js', () => ({ isAsleepStrict: async () => false }));
vi.mock('../../../src/tracking/user-profile.js', () => ({ getMuteState: () => ({ level: 0, temporary: false }) }));
vi.mock('../../../src/pipeline/correction-cooldown.js', () => ({
  isCorrectionCooling: async () => false, isLocallyCorrectionCooling: () => false,
}));
vi.mock('../../../src/platform/onebot-notices.js', () => ({ isOneBotMessageRecalled: () => false,
  filterRecalledOneBotMessages: (_chatId: number, messages: unknown[]) => messages }));
vi.mock('../../../src/ai/fallback.js', () => ({ callWithFallback: f.llm }));
vi.mock('../../../src/cron/activation-policy.js', () => ({ checkProactiveActivation: async () => ({ allowed: true }) }));
vi.mock('../../../src/cron/proactive-coordinator.js', () => ({ tryAcquireProactiveSlot: async () => true, markProactiveSent: async () => {} }));
vi.mock('../../../src/sandbox/codeact/runner.js', () => ({ executeIsolatedCode: f.isolated }));
vi.mock('../../../src/subagent/activation-policy.js', () => ({ checkCodeActActivation: () => ({ allowed: true }),
  checkCodeActTaskActivation: () => ({ allowed: true }), holdCodeActTask: vi.fn() }));
vi.mock('../../../src/subagent/task-store.js', () => ({ persistCodeActTask: f.persist }));
vi.mock('../../../src/subagent/queue.js', () => ({ enqueueResumeCodeActJob: f.resume }));
vi.mock('../../../src/meta/global-state.js', () => ({ getGlobalState: () => ({ putTask: f.putTask, enqueueCallbackAsync: f.callbacks }) }));
vi.mock('../../../src/meta/session-digest.js', () => ({ persistDigest: vi.fn(), searchDigests: vi.fn(() => []) }));
vi.mock('../../../src/meta/answered.js', () => ({ markMessageAnswered: f.answered, answeredTimestamps: f.answeredTimestamps }));
vi.mock('../../../src/meta/speaker-burst.js', () => ({ clearSpeakerBurst: vi.fn(async () => {}) }));
vi.mock('../../../src/agent/checkpoint.js', () => ({ loadCheckpoint: f.loadCheckpoint, saveCheckpoint: f.checkpoint,
  registerAgentChat: vi.fn(async () => {}), unregisterAgentChat: vi.fn(async () => {}), clearCheckpoint: vi.fn(async () => {}) }));
vi.mock('../../../src/agent/interrupts.js', () => ({ drainInterrupts: vi.fn(async () => []), isHardStop: () => false }));
vi.mock('../../../src/agent/compaction.js', async original => ({
  ...await original<typeof import('../../../src/agent/compaction.js')>(),
  compactHistory: vi.fn(),
}));
vi.mock('../../../src/agent/task-runtime-events.js', () => ({ emitTaskRuntimeEvent: vi.fn(() => 'synthetic-event') }));
vi.mock('../../../src/agent/task-evidence-store.js', () => ({ saveTaskEvidence: f.finalEvidence }));
vi.mock('../../../src/agent/cognitive-debts.js', () => ({ createDebt: f.createDebt, resolveOpenDebtsByTaskWithEvidence: vi.fn() }));
vi.mock('../../../src/agent/cognitive-events.js', () => ({ appendCognitiveEvent: vi.fn() }));
vi.mock('../../../src/agent/predictions.js', () => ({ recordPrediction: vi.fn() }));
vi.mock('../../../src/agent/social-predictions.js', () => ({ recordSocialDeliveryPrediction: vi.fn() }));
vi.mock('../../../src/agent/task-progress.js', () => ({ markTaskVisible: vi.fn() }));
vi.mock('../../../src/tracking/self-history.js', () => ({ recordSelfReply: vi.fn(), getRecentBotTextsInChat: () => [] }));
vi.mock('../../../src/subagent/room-awareness.js', () => ({ renderRoomAwareness: async () => ({ text: '', signals: [] }) }));
vi.mock('../../../src/metrics/registry.js', () => ({ incrCounter: f.incrCounter, observeHistogram: f.observeHistogram }));
vi.mock('../../../src/memory/chroma.js', () => ({ searchMemory: vi.fn(async () => []), searchMemoryByUser: vi.fn(async () => []),
  memorizeAcknowledgedDelivery: vi.fn() }));
vi.mock('../../../src/knowledge/sticker/store.js', () => ({ getReadyStickersByIntent: () => [] }));
vi.mock('../../../src/tracking/person-identity.js', () => ({ getPersonIdentity: () => null, buildCrossGroupInjection: () => '' }));
vi.mock('../../../src/pipeline/reply/anti-repeat.js', () => ({ checkNearDuplicate: async () => ({ isNearDuplicate: false }) }));
vi.mock('../../../src/pipeline/reply/segmenter.js', () => ({ REPLY_SPLIT_CHAR_THRESHOLD: 1000, segmentReply: (text: string) => ({ segments: [text] }), calculateTypingDelay: () => 0 }));
vi.mock('../../../src/pipeline/reply/prompt-builder.js', () => ({ buildCodeActIdentityPrompt: () => 'synthetic identity' }));
vi.mock('../../../src/sandbox/paths.js', () => ({ resolveSandboxRoot: () => '/sandbox' }));
vi.mock('../../../src/bot/bot.js', () => ({ getBotUid: () => 2 ** 52 + 1, getBotDisplayName: () => 'Bot' }));
vi.mock('../../../src/bot/sender/telegram.js', () => ({ sendMessage: f.sends, sendMessageDetailed: f.detailed,
  sendChatAction: vi.fn(async () => {}), sendSticker: vi.fn(), reactToMessage: vi.fn() }));
vi.mock('../../../src/context-engine/index.js', () => ({
  getContextEngine: () => ({ assemble: async () => ({ prompt: 'synthetic prefix\n\nsynthetic task', cachePrefix: 'synthetic prefix', manifest: { unchangedContextRatio: 0 } }) }),
  staticText: vi.fn(), ephemeralText: vi.fn(), volatileText: vi.fn(), deltaText: vi.fn(),
}));
vi.mock('../../../src/subagent/prompt-inputs.js', () => ({ collectPromptInputs: async () => ({
  journal: '', journalChannelLink: null, scratchBlock: '', chatStyleLine: '', identity: '', masterBlock: '',
  recentCtx: '', permanent: '', roster: '', targetBlock: '', memoryBlock: '', selfStateLine: '',
  stableSystemPrompt: '', dynamicSystemPrompt: '',
  injectedExperienceIds: [], injectedSkillIds: [], injectedPolicyIds: [], groundingBlock: '', relationshipBlock: '',
  workspaceBlock: '', learnedBlock: '',
}) }));

import { runCodeActTask } from '../../../src/subagent/executor.js';

function task(overrides: Partial<DispatchTask> = {}): DispatchTask {
  return {
    id: 'synthetic-deadline-task',
    chatId: 20,
    createdAt: Date.now(),
    status: 'queued',
    contentDirection: 'synthetic chat',
    quoteMessageIds: [42],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(f.cfg, {
    CODEACT_DEADLINE_ENABLED: false,
    CODEACT_FIRST_ACK_DEADLINE_MS: 1000,
    CODEACT_TURN_DEADLINE_MS: 30_000,
    CODEACT_TASK_DEADLINE_MS: 180_000,
    CODEACT_TIMEOUT_RECOVERY_ENABLED: false,
    CODEACT_TIMEOUT_RECOVERY_MAX: 1,
    AGENT_LOOP_ENABLED: false,
    AGENT_MAX_SEGMENTS: 4,
  });
  f.loadCheckpoint.mockReset().mockResolvedValue(null);
  f.sends.mockReset().mockResolvedValue(123);
  f.llm.mockReset().mockResolvedValue({ content: '```js\nawait runtime.endTask("done");\n```' });
  f.isolated.mockReset().mockImplementation(async (_code: string, capabilities: CodeActCapabilities) => {
    await capabilities.get('runtime.endTask')!('done');
    return { value: undefined, logs: [] };
  });
});

describe('S03 executor deadline wiring', () => {
  it('renders live interrupts on the Beijing day across UTC midnight offsets', async () => {
    const { drainInterrupts } = await import('../../../src/agent/interrupts.js');
    vi.mocked(drainInterrupts).mockResolvedValueOnce([{
      from: 'tester', text: 'update', at: Date.parse('2026-12-24T16:05:00Z'), messageId: 7,
    }]);
    await runCodeActTask(task());
    expect(f.llm).toHaveBeenCalledWith(expect.objectContaining({ messages: expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining('2026/12/25 00:05:00') }),
    ]) }));
  });

  it.each(['   ', '(读取失败)'])('does not report an unsent failsafe as delivered: %j', async content => {
    f.llm.mockRejectedValueOnce(new Error('model outage')).mockResolvedValueOnce({ content });
    const current = task();
    await runCodeActTask(current);
    expect(f.llm).toHaveBeenCalledTimes(2);
    expect(f.sends).not.toHaveBeenCalled();
    expect(current).toMatchObject({ status: 'failed', resultSummary: 'failed_silent' });
  });

  it('bounds the failsafe by the remaining task budget and discards late text', async () => {
    f.cfg.CODEACT_DEADLINE_ENABLED = true;
    f.cfg.CODEACT_TASK_DEADLINE_MS = 5000;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      f.llm.mockImplementationOnce(async () => { now += 4000; throw new Error('model outage'); })
        .mockImplementationOnce(async () => { now += 1001; return { content: 'late answer' }; });
      const current = task();
      await runCodeActTask(current);
      expect(f.llm.mock.calls[1]?.[0]).toMatchObject({ totalTimeoutMs: 1000 });
      expect(f.sends).not.toHaveBeenCalled();
      expect(current).toMatchObject({ status: 'failed', resultSummary: 'failed_timeout' });
    } finally { clock.mockRestore(); }
  });

  it('deadline 开启时把单轮预算传给 callWithFallback.totalTimeoutMs', async () => {
    f.cfg.CODEACT_DEADLINE_ENABLED = true;
    f.cfg.CODEACT_TURN_DEADLINE_MS = 1234;
    f.cfg.CODEACT_TASK_DEADLINE_MS = 60_000;
    await runCodeActTask(task());
    expect(f.llm).toHaveBeenCalledTimes(1);
    const [call] = f.llm.mock.calls[0] as unknown as [{ totalTimeoutMs?: number }];
    expect(call.totalTimeoutMs).toBeGreaterThan(0);
    expect(call.totalTimeoutMs).toBeLessThanOrEqual(1234);
  });

  it('deadline 关闭时不传 totalTimeoutMs（保持旧行为）', async () => {
    await runCodeActTask(task());
    const [call] = f.llm.mock.calls[0] as unknown as [{ totalTimeoutMs?: number }];
    expect(call.totalTimeoutMs).toBeUndefined();
  });

  it('单轮 AI_CALL_DEADLINE → failed_turn_deadline，不再走 failsafe 回复', async () => {
    f.cfg.CODEACT_DEADLINE_ENABLED = true;
    f.cfg.CODEACT_TURN_DEADLINE_MS = 50;
    f.llm.mockRejectedValueOnce(Object.assign(new Error('AI call deadline exceeded'), { code: 'AI_CALL_DEADLINE' }));
    const current = task();
    await runCodeActTask(current);
    expect(f.llm).toHaveBeenCalledTimes(1);
    expect(f.sends).not.toHaveBeenCalled();
    expect(current).toMatchObject({ status: 'failed', resultSummary: 'failed_turn_deadline' });
    expect(f.incrCounter).toHaveBeenCalledWith('codeact_deadline_exceeded_total', expect.objectContaining({ kind: 'turn' }));
  });

  it('任务总 deadline 到点 → failed_timeout 且不再开新 LLM 轮', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      f.cfg.CODEACT_DEADLINE_ENABLED = true;
      f.cfg.CODEACT_TURN_DEADLINE_MS = 1000;
      f.cfg.CODEACT_TASK_DEADLINE_MS = 500;
      f.llm.mockResolvedValue({ content: '```js\nreturn "still working";\n```' });
      f.isolated.mockImplementation(async () => {
        now += 600;
        return { value: 'still working', logs: [] };
      });
      const current = task();
      await runCodeActTask(current);
      expect(f.llm).toHaveBeenCalledTimes(1);
      expect(f.sends).not.toHaveBeenCalled();
      expect(current).toMatchObject({ status: 'failed', resultSummary: 'failed_timeout' });
      expect(f.incrCounter).toHaveBeenCalledWith('codeact_deadline_exceeded_total', expect.objectContaining({ kind: 'task' }));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('任务已产出（sendText）后模型失败 → task_failsafe 只允许诚实报告，不「随便接一句」', async () => {
    f.llm
      .mockResolvedValueOnce({ content: '```js\nawait telegram.sendText("先做了一半", 42);\n```' })
      .mockRejectedValueOnce(new Error('synthetic model outage'))
      .mockResolvedValueOnce({ content: '任务没完成：模型调用中断了。' });
    f.isolated.mockImplementation(async (_code: string, capabilities: CodeActCapabilities) => {
      await capabilities.get('telegram.sendText')!('先做了一半', 42);
      return { value: undefined, logs: [] };
    });
    const current = task();
    await runCodeActTask(current);
    expect(f.llm).toHaveBeenCalledTimes(3);
    const [failsafeCall] = f.llm.mock.calls[2] as unknown as [{ systemCachePrefix: string; messages: Array<{ content: string }> }];
    expect(failsafeCall.systemCachePrefix).toContain('不要随便接一句');
    expect(failsafeCall.systemCachePrefix).not.toContain('自然接一句即可');
    expect(failsafeCall.messages[1]!.content).toContain('任务未完成');
    expect(current.resultSummary).toBe('failed_task_failsafe_reported');
    expect(current.status).toBe('failed');
  });

  it('总 deadline 到点且开启恢复 → 存 checkpoint 并续跑，且记录恢复次数', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      f.cfg.CODEACT_DEADLINE_ENABLED = true;
      f.cfg.CODEACT_TASK_DEADLINE_MS = 500;
      f.cfg.CODEACT_TIMEOUT_RECOVERY_ENABLED = true;
      f.cfg.AGENT_LOOP_ENABLED = true;
      f.cfg.CODEACT_TIMEOUT_RECOVERY_MAX = 1;
      f.llm.mockResolvedValue({ content: '```js\nawait telegram.sendText("有进展", 42);\n```' });
      f.isolated.mockImplementation(async (_code: string, capabilities: CodeActCapabilities) => {
        await capabilities.get('telegram.sendText')!('有进展', 42);
        now += 600;
        return { value: undefined, logs: [] };
      });
      const current = task();
      await runCodeActTask(current);
      expect(f.checkpoint).toHaveBeenCalledTimes(1);
      expect(f.resume).toHaveBeenCalledTimes(1);
      expect(current.timeoutRecoveries).toBe(1);
      expect(current.status).toBe('queued');
      expect(current.segment).toBe(1);
      expect(current.resultSummary).toBeUndefined(); // 续跑未终态，不能伪造完成摘要
      expect(f.resume).toHaveBeenCalledWith(expect.objectContaining({ id: current.id, status: 'queued', timeoutRecoveries: 1 }));
      expect(f.incrCounter).toHaveBeenCalledWith('codeact_timeout_recovery_total', expect.objectContaining({ outcome: 'resumed' }));
    } finally {
      nowSpy.mockRestore();
    }
  });
});
