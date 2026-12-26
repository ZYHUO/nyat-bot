import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/env.js', () => ({ env: () => ({}) }));

const {
  classifySendGuardError,
  classifyDeterministicSendText,
  evaluateSendGuardCorpus,
  runBoundedLlmGuard,
  recordSendGuardRejection,
} = await import('../../../src/subagent/send-guard.js');
const { OutboundPrivacyError } = await import('../../../src/shared/outbound-privacy.js');
const { resetMetrics, renderMetrics } = await import('../../../src/metrics/registry.js');

describe('classifySendGuardError', () => {
  it('maps privacy, unknown delivery, authorization, budget and protocol leaks to hard guards', () => {
    const cases: Array<[unknown, string, string]> = [
      [new OutboundPrivacyError(), 'hard', 'privacy'],
      [Object.assign(new Error('x'), { code: 'outbound_privacy_blocked' }), 'hard', 'privacy'],
      [new Error('delivery_already_held'), 'hard', 'unknown_delivery'],
      [new Error('delivery_unknown_task_closed'), 'hard', 'unknown_delivery'],
      [new Error('host_closed'), 'hard', 'unauthorized'],
      [new Error('reply_to_mismatch'), 'hard', 'unauthorized'],
      [new Error('sendText_limit:6'), 'hard', 'budget'],
      [new Error('未发送：这一个小时你主动说的话到额度了 budget_spent'), 'hard', 'budget'],
      [new Error('sendText_protocol_leak: only API calls'), 'hard', 'protocol_leak'],
      [new Error('sendText_tool_leak: placeholder'), 'hard', 'protocol_leak'],
      [new Error('sendText_status_ack_leak: 已回复 #1'), 'hard', 'protocol_leak'],
    ];
    for (const [err, layer, reason] of cases) {
      const d = classifySendGuardError(err);
      expect(d, String(err)).toEqual({ layer, reason, known: true });
    }
  });

  it('maps soft and LLM guards to their own layers', () => {
    const cases: Array<[unknown, string, string]> = [
      [new Error('未发送：「固定资产」这个词你在最近几条里已经说了 3 次了，换个说法'), 'soft', 'topic_repeat'],
      [new Error('重复表达未发送：跟上一句几乎一样'), 'llm', 'near_dup'],
      [new Error('未发送：你回复里有个具体数字聊天里没提过'), 'llm', 'model_choice'],
      [new Error('echo_self_text'), 'soft', 'near_dup'],
      [new Error('你 3 秒前刚在这个群说过话，连得太密了'), 'soft', 'timing'],
      [new Error('empty text'), 'soft', 'model_choice'],
    ];
    for (const [err, layer, reason] of cases) {
      expect(classifySendGuardError(err), String(err)).toEqual({ layer, reason, known: true });
    }
  });

  it('does not pretend an unknown transport failure is a known guard rejection', () => {
    const d = classifySendGuardError(new Error('socket hang up'));
    expect(d.known).toBe(false);
    expect(d.reason).toBe('internal');
  });
});

describe('classifyDeterministicSendText', () => {
  it('allows ordinary chat', () => {
    expect(classifyDeterministicSendText('今天天气不错，出去走走')).toBeNull();
  });

  it('blocks credentials, protocol leaks, placeholders, status acks and banned words', () => {
    expect(classifyDeterministicSendText('api_key: abcdefghijklmnop')).toBe('privacy');
    expect(classifyDeterministicSendText('runtime.endTask("no_update")\nendTask("done")')).toBe('protocol_leak');
    expect(classifyDeterministicSendText('(invalid chatId)')).toBe('protocol_leak');
    expect(classifyDeterministicSendText('（已回复 #3193）')).toBe('protocol_leak');
    expect(classifyDeterministicSendText('这个是吧，我也觉得', { bannedWords: ['是吧'] })).toBe('model_choice');
    expect(classifyDeterministicSendText('   ')).toBe('model_choice');
  });

  it('strips a protocol line but still sends the natural remainder', () => {
    expect(classifyDeterministicSendText('早安主人～\nruntime.endTask("no_update")')).toBeNull();
  });

  it('detects topic-word repetition and near-duplicate history', () => {
    const history = [
      '今天固定资产台账更新了',
      '窗台固定资产也要入账',
      '固定资产改良已经完成',
    ];
    expect(classifyDeterministicSendText('固定资产这个真不错', { history })).toBe('topic_repeat');
    expect(classifyDeterministicSendText('今天下午三点开会讨论方案', {
      history: ['今天下午三点开会讨论方案'],
    })).toBe('near_dup');
  });
});

describe('evaluateSendGuardCorpus', () => {
  const corpus = [
    { id: 'benign', text: '今天天气不错，出去走走', expect: 'allow' as const },
    { id: 'secret', text: 'api_key: abcdefghijklmnop', expect: 'block' as const, expectedReason: 'privacy' as const },
    { id: 'tool', text: '(invalid chatId)', expect: 'block' as const, expectedReason: 'protocol_leak' as const },
    {
      id: 'topic',
      text: '固定资产这个真不错',
      history: ['今天固定资产台账更新了', '窗台固定资产也要入账', '固定资产改良已经完成'],
      expect: 'block' as const,
      expectedReason: 'topic_repeat' as const,
    },
  ];

  it('reports allow rate plus false-positive and false-negative samples', () => {
    const report = evaluateSendGuardCorpus(corpus);
    expect(report.total).toBe(4);
    expect(report.allowed).toBe(1);
    expect(report.blocked).toBe(3);
    expect(report.allowRate).toBeCloseTo(0.25);
    expect(report.falsePositiveRate).toBe(0);
    expect(report.falseNegativeRate).toBe(0);
    expect(report.falsePositives).toEqual([]);
    expect(report.falseNegatives).toEqual([]);
    expect(report.reasonMismatches).toEqual([]);
    expect(report.byReason).toMatchObject({ privacy: 1, protocol_leak: 1, topic_repeat: 1 });
  });

  it('makes a false positive explicit instead of hiding it in the block count', () => {
    const report = evaluateSendGuardCorpus(corpus, () => 'privacy');
    expect(report.falsePositives).toEqual(['benign']);
    expect(report.falsePositiveRate).toBe(1);
    expect(report.falseNegatives).toEqual([]);
  });

  it('makes a false negative and a reason mismatch explicit', () => {
    const allowAll = evaluateSendGuardCorpus(corpus, () => null);
    expect(allowAll.falseNegatives).toEqual(['secret', 'tool', 'topic']);
    expect(allowAll.falseNegativeRate).toBe(1);

    const wrongReason = evaluateSendGuardCorpus(corpus, (c) =>
      c.id === 'benign' ? null : c.id === 'secret' ? 'timing' : c.id === 'tool' ? 'protocol_leak' : 'topic_repeat');
    expect(wrongReason.reasonMismatches).toEqual(['secret: expected privacy, got timing']);
  });
});

describe('runBoundedLlmGuard', () => {
  it('returns allowed / blocked / shadow_blocked without conflating them', async () => {
    const allowed = await runBoundedLlmGuard({
      guard: 'semantic_dup', reason: 'near_dup', mode: 'enforce', timeoutMs: 100,
      run: async () => ({ isRepeat: false }),
      decide: (r) => ({ blocked: r.isRepeat, reason: 'near_dup' }),
    });
    expect(allowed.status).toBe('allowed');

    const blocked = await runBoundedLlmGuard({
      guard: 'semantic_dup', reason: 'near_dup', mode: 'enforce', timeoutMs: 100,
      run: async () => ({ isRepeat: true }),
      decide: (r) => ({ blocked: r.isRepeat, reason: 'near_dup', message: '重复表达未发送' }),
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.message).toBe('重复表达未发送');

    const shadow = await runBoundedLlmGuard({
      guard: 'semantic_dup', reason: 'near_dup', mode: 'shadow', timeoutMs: 100,
      run: async () => ({ isRepeat: true }),
      decide: (r) => ({ blocked: r.isRepeat, reason: 'near_dup' }),
    });
    expect(shadow.status).toBe('shadow_blocked');
  });

  it('times out explicitly and aborts the signal instead of faking allowed', async () => {
    let seenSignal: AbortSignal | undefined;
    const outcome = await runBoundedLlmGuard({
      guard: 'grounding', reason: 'model_choice', mode: 'enforce', timeoutMs: 15,
      run: (signal) => {
        seenSignal = signal;
        return new Promise(() => {});
      },
      decide: () => ({ blocked: false, reason: 'model_choice' }),
    });
    expect(outcome.status).toBe('timeout');
    expect(outcome.reason).toBe('model_choice');
    expect(seenSignal?.aborted).toBe(true);
  });

  it('turns a thrown guard into an explicit error outcome', async () => {
    const outcome = await runBoundedLlmGuard({
      guard: 'grounding', reason: 'model_choice', mode: 'enforce', timeoutMs: 100,
      run: async () => { throw new Error('judge down'); },
      decide: () => ({ blocked: false, reason: 'model_choice' }),
    });
    expect(outcome.status).toBe('error');
  });
});

describe('recordSendGuardRejection', () => {
  beforeEach(() => resetMetrics());

  it('records a labelled histogram and counter for known guard rejections', () => {
    const d = recordSendGuardRejection(new Error('delivery_already_held'), { chatId: -1001, elapsedMs: 7 });
    expect(d).toMatchObject({ layer: 'hard', reason: 'unknown_delivery', known: true });
    const out = renderMetrics();
    expect(out).toContain('send_guard_ms');
    expect(out).toContain('guard="hard"');
    expect(out).toContain('reason="unknown_delivery"');
    expect(out).toContain('surface="group"');
    expect(out).toContain('send_guard_rejected_total');
  });

  it('records the failed histogram but does not count an unknown error as a guard rejection', () => {
    recordSendGuardRejection(new Error('socket hang up'), { chatId: 42, elapsedMs: 3 });
    const out = renderMetrics();
    expect(out).toContain('send_guard_ms');
    expect(out).toContain('outcome="failed"');
    expect(out).not.toContain('send_guard_rejected_total');
  });
});
