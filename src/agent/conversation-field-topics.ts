// Bounded, deterministic conversation topic labels for ConversationField.
//
// This module inspects recent messages transiently, but only returns coarse
// labels. It must never return message text, captions, URLs, usernames, or
// model reasoning. Unknown inputs fail closed to an empty label list.

import type { FormattedMessage } from '../shared/types.js';

export const CONVERSATION_TOPIC_LABELS = [
  'bot_addressed',
  'unresolved_question',
  'question',
  'multi_party',
  'high_pace',
  'reply_edge',
  'link',
  'photo',
  'sticker',
  'voice',
  'document',
  'mention',
] as const;

export type ConversationTopic = typeof CONVERSATION_TOPIC_LABELS[number];

export interface ConversationTopicOptions {
  /** Hard cap on returned labels. Default 6, max 12. */
  maxTopics?: number;
  /** Only inspect the last N timestamped messages. Default 30, max 60. */
  window?: number;
  /** Bot uid, used to label replies addressed to the bot. */
  botUid?: number;
  /** Host already observed that the latest human message addresses the bot. */
  botAddressed?: boolean;
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isHumanMessage(message: FormattedMessage): boolean {
  return message.isBot !== true && message.role !== 'assistant';
}

function textOf(message: FormattedMessage): string {
  return message.textContent || message.captionContent || '';
}

/**
 * Extract a stable, coarse topic set from a bounded recent window.
 * The output order is fixed by CONVERSATION_TOPIC_LABELS, not by input order.
 */
export function extractConversationTopics(
  messages: readonly FormattedMessage[],
  options: ConversationTopicOptions = {},
): ConversationTopic[] {
  try {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const window = boundedInt(options.window, 30, 1, 60);
    const maxTopics = boundedInt(options.maxTopics, 6, 1, CONVERSATION_TOPIC_LABELS.length);
    const recent = messages
      .filter((message) => message && Number.isSafeInteger(message.timestamp) && message.timestamp > 0)
      .slice(-window);
    if (recent.length === 0) return [];

    const flags = new Set<ConversationTopic>();
    const humanUids = new Set<number>();
    let lastHumanQuestionIndex = -1;
    let lastBotIndex = -1;
    let latestTimestamp = 0;
    for (const message of recent) {
      if (message.timestamp > latestTimestamp) latestTimestamp = message.timestamp;
    }
    let messagesLastMinute = 0;

    for (let index = 0; index < recent.length; index += 1) {
      const message = recent[index]!;
      const human = isHumanMessage(message);
      const text = textOf(message);
      if (human) {
        if (message.uid > 0) humanUids.add(message.uid);
        if (message.timestamp >= latestTimestamp - 60) messagesLastMinute += 1;
        if (/\?\s*$|？\s*$/.test(text)) {
          flags.add('question');
          lastHumanQuestionIndex = index;
        }
        if (/https?:\/\/|www\./i.test(text)) flags.add('link');
        if (/@[A-Za-z0-9_]+/.test(text)) flags.add('mention');
      } else {
        lastBotIndex = index;
      }
      if (message.sticker) flags.add('sticker');
      if (message.imageFileId) flags.add('photo');
      if (message.voiceFileId || message.audioFileId) flags.add('voice');
      if (message.documentFileId) flags.add('document');
      if (message.replyTo) {
        flags.add('reply_edge');
        if (options.botUid !== undefined && options.botUid > 0 && message.replyTo.uid === options.botUid) {
          flags.add('bot_addressed');
        }
      }
    }

    if (lastHumanQuestionIndex > lastBotIndex) flags.add('unresolved_question');
    if (humanUids.size >= 3) flags.add('multi_party');
    if (messagesLastMinute >= 5) flags.add('high_pace');
    if (options.botAddressed === true) flags.add('bot_addressed');

    return CONVERSATION_TOPIC_LABELS.filter((label) => flags.has(label)).slice(0, maxTopics);
  } catch {
    return [];
  }
}
