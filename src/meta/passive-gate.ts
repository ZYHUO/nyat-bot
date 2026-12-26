import type { FormattedMessage } from '../shared/types.js';
import { getBotUid } from '../bot/bot.js';
import { logger } from '../shared/logger.js';
import { getRecent } from '../pipeline/context/manager.js';
import {
  getChatState,
  getGateCooldownRemainingMs,
  isInContinuation,
} from '../pipeline/timing/chat-runtime.js';
import {
  computeEngagement,
  HARD_PASS_BUDGET,
  isBotMonologueTrail,
} from '../pipeline/heart/engagement.js';
import {
  armMetaPassiveRefractory,
  shouldSuppressMetaPassiveDispatch,
} from './passive-refractory.js';
import { isCorrectionCooling } from '../pipeline/correction-cooldown.js';

export interface MetaPassiveGateResult {
  verdict: 'allow' | 'silence';
  reason: string;
}

/** Physical pacing only; whether a passive message deserves a reply belongs to Meta. */
export async function evaluateMetaPassiveGate(
  chatId: number,
  formatted: FormattedMessage,
): Promise<MetaPassiveGateResult> {
  if (chatId > 0) return { verdict: 'allow', reason: 'dm' };
  if (await isCorrectionCooling(chatId)) return { verdict: 'silence', reason: 'correction_cooling' };
  if (await shouldSuppressMetaPassiveDispatch(chatId)) {
    return { verdict: 'silence', reason: 'busy_or_recent_reply' };
  }

  const recent = await getRecent(chatId, 40, formatted.messageThreadId).catch(() => [formatted]);
  const botUid = getBotUid(chatId) || 0;
  if (isBotMonologueTrail(recent, botUid, 8, formatted.messageId)) {
    return { verdict: 'silence', reason: 'bot_monologue' };
  }

  const state = await getChatState(chatId).catch(() => undefined);
  if (!state || !isInContinuation(state)) {
    const cooldownRemainingMs = await getGateCooldownRemainingMs(chatId, state).catch(() => 0);
    if (cooldownRemainingMs > 0) return { verdict: 'silence', reason: 'cooldown' };
    const nowSec = Math.floor(Date.now() / 1000);
    const messagesLast5Min = recent.filter((message) => nowSec - (message.timestamp || 0) < 300).length;
    const engagement = computeEngagement(recent, botUid, messagesLast5Min);
    if (engagement.budget <= HARD_PASS_BUDGET) {
      logger.info(
        { chatId, messageId: formatted.messageId, factors: engagement.factors },
        'Meta passive gate: engagement hard-pass',
      );
      return { verdict: 'silence', reason: 'engagement' };
    }
  }

  if (!await armMetaPassiveRefractory(chatId)) {
    return { verdict: 'silence', reason: 'parallel_passive' };
  }
  return { verdict: 'allow', reason: 'passive_admitted' };
}
