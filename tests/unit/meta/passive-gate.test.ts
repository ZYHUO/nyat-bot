import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getRecent: vi.fn(),
  getChatState: vi.fn(),
  getGateCooldownRemainingMs: vi.fn(),
  isInContinuation: vi.fn(),
  computeEngagement: vi.fn(),
  isBotMonologueTrail: vi.fn(),
  shouldSuppressMetaPassiveDispatch: vi.fn(),
  armMetaPassiveRefractory: vi.fn(),
  isCorrectionCooling: vi.fn(),
}));

vi.mock('../../../src/bot/bot.js', () => ({ getBotUid: () => 99 }));
vi.mock('../../../src/pipeline/context/manager.js', () => ({ getRecent: mocks.getRecent }));
vi.mock('../../../src/pipeline/timing/chat-runtime.js', () => ({
  getChatState: mocks.getChatState,
  getGateCooldownRemainingMs: mocks.getGateCooldownRemainingMs,
  isInContinuation: mocks.isInContinuation,
}));
vi.mock('../../../src/pipeline/heart/engagement.js', () => ({
  computeEngagement: mocks.computeEngagement,
  HARD_PASS_BUDGET: 0.12,
  isBotMonologueTrail: mocks.isBotMonologueTrail,
}));
vi.mock('../../../src/meta/passive-refractory.js', () => ({
  shouldSuppressMetaPassiveDispatch: mocks.shouldSuppressMetaPassiveDispatch,
  armMetaPassiveRefractory: mocks.armMetaPassiveRefractory,
}));
vi.mock('../../../src/pipeline/correction-cooldown.js', () => ({ isCorrectionCooling: mocks.isCorrectionCooling }));

import { evaluateMetaPassiveGate } from '../../../src/meta/passive-gate.js';
import type { FormattedMessage } from '../../../src/shared/types.js';

const message: FormattedMessage = {
  role: 'user', uid: 42, username: 'u', fullName: 'U', timestamp: 1,
  messageId: 7, textContent: 'hi', isForwarded: false,
};

describe('Meta passive gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRecent.mockResolvedValue([message]);
    mocks.getChatState.mockResolvedValue({ state: 'RUNNING' });
    mocks.getGateCooldownRemainingMs.mockResolvedValue(0);
    mocks.isInContinuation.mockReturnValue(false);
    mocks.computeEngagement.mockReturnValue({ budget: 1, note: null, factors: [] });
    mocks.isBotMonologueTrail.mockReturnValue(false);
    mocks.shouldSuppressMetaPassiveDispatch.mockResolvedValue(false);
    mocks.armMetaPassiveRefractory.mockResolvedValue(true);
    mocks.isCorrectionCooling.mockResolvedValue(false);
  });

  it('allows DM without group pacing', async () => {
    expect(await evaluateMetaPassiveGate(123, message)).toEqual({ verdict: 'allow', reason: 'dm' });
    expect(mocks.getRecent).not.toHaveBeenCalled();
  });

  it('silences busy or recently replied chats', async () => {
    mocks.shouldSuppressMetaPassiveDispatch.mockResolvedValue(true);
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'silence', reason: 'busy_or_recent_reply' });
  });

  it('silences bot monologue trails', async () => {
    mocks.isBotMonologueTrail.mockReturnValue(true);
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'silence', reason: 'bot_monologue' });
  });

  it('silences cooldown and engagement hard-pass', async () => {
    mocks.getGateCooldownRemainingMs.mockResolvedValue(1000);
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'silence', reason: 'cooldown' });
    mocks.getGateCooldownRemainingMs.mockResolvedValue(0);
    mocks.computeEngagement.mockReturnValue({ budget: 0, note: null, factors: ['share=50%'] });
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'silence', reason: 'engagement' });
  });

  it('arms one passive dispatch and rejects parallel passive messages', async () => {
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'allow', reason: 'passive_admitted' });
    expect(mocks.armMetaPassiveRefractory).toHaveBeenCalledWith(-100);
    mocks.armMetaPassiveRefractory.mockResolvedValue(false);
    expect(await evaluateMetaPassiveGate(-100, message)).toEqual({ verdict: 'silence', reason: 'parallel_passive' });
  });
});
