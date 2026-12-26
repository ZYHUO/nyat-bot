import type { FormattedMessage, JudgeResult } from '../shared/types.js';
import { getBotUid } from '../bot/bot.js';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { sender } from '../pipeline/shared.js';
import { dispatchCommand, tryMuteCommandIntercepts } from '../pipeline/stages/intercepts.js';
import { detectCommandIntent } from '../pipeline/nl-commands.js';
import { isPlatformInternalId } from '../platform/identity-store.js';
import { classifyBotMessage } from '../tracking/bot-classifier.js';

const OWN_SLASH_COMMANDS = new Set([
  '/checkin',
  '/help',
  '/status',
  '/stats',
  '/muteme',
  '/unmuteme',
  '/watch',
  '/game',
  '/feature',
  '/setdefault',
  '/cards',
  '/wish',
  '/skill',
  '/journal_config',
]);

export interface OwnSlashCommand {
  cmd: string;
  arg: string;
}

export function parseOwnSlashCommand(text: string, botUsername: string): OwnSlashCommand | null {
  const match = text.trim().match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/);
  if (!match?.[1]) return null;
  if (match[2] && match[2].toLowerCase() !== botUsername.toLowerCase()) return null;
  return { cmd: `/${match[1].toLowerCase()}`, arg: (match[3] ?? '').trim() };
}

async function renderLlmCommand(chatId: number, formatted: FormattedMessage): Promise<void> {
  const [{ getRecent, addAssistant }, { generateReply }] = await Promise.all([
    import('../pipeline/context/manager.js'),
    import('../pipeline/reply/reply.js'),
  ]);
  const recent = await getRecent(chatId, 30, formatted.messageThreadId);
  const result = await generateReply(
    formatted,
    {
      recent,
      semantic: [],
      thread: [],
      entity: [],
      merged: recent,
      tokenCount: 0,
    },
    'REPLY',
    chatId,
    getBotUid(chatId),
    'direct',
    undefined,
    { isAddressed: true, toolDecisionHandled: true },
  );
  for (const reply of result.replies) {
    const text = reply.replyContent.trim();
    if (!text) continue;
    const sent = await sender.sendDirect(chatId, text, reply.targetMessageId || formatted.messageId);
    if (sent.messageId) {
      await addAssistant(chatId, { textContent: text, messageId: sent.messageId }, formatted.messageThreadId);
      const [{ recordBotReply }, { markBotSpoke }] = await Promise.all([
        import('../pipeline/timing/chat-runtime.js'),
        import('../tracking/social-needs.js'),
      ]);
      await recordBotReply(chatId).catch(() => {});
      await markBotSpoke(chatId).catch(() => {});
    }
  }
}

async function handleLlmCommand(chatId: number, formatted: FormattedMessage): Promise<void> {
  if (chatId > 0) {
    await sender.sendDirect(chatId, '签到和统计功能只在群里有效喵~', formatted.messageId);
    return;
  }
  await renderLlmCommand(chatId, formatted);
}

export async function tryMetaCommand(
  chatId: number,
  formatted: FormattedMessage,
  opts: { isDirect: boolean; botUsername: string },
): Promise<'handled' | 'continue'> {
  const text = (formatted.textContent || formatted.captionContent || '').trim();
  const slash = parseOwnSlashCommand(text, opts.botUsername);
  if (slash) {
    if (formatted.isAnonymous) return 'handled';
    if (slash.cmd === '/muteme' || slash.cmd === '/unmuteme') {
      const judgeResult: JudgeResult = {
        action: 'REPLY',
        level: 'L0_RULE',
        rule: slash.cmd === '/muteme' ? 'self_mute_request' : 'self_unmute_request',
        latencyMs: 0,
      };
      await tryMuteCommandIntercepts(chatId, formatted, judgeResult);
      return 'handled';
    }
    if (slash.cmd === '/checkin' || slash.cmd === '/stats') {
      await handleLlmCommand(chatId, formatted);
      return 'handled';
    }
    if (OWN_SLASH_COMMANDS.has(slash.cmd)) {
      await dispatchCommand(chatId, formatted, slash.cmd, slash.arg);
    }
    return 'handled';
  }

  const addressed = chatId > 0 || opts.isDirect;
  if (!formatted.isAnonymous && addressed && text && !text.startsWith('/')) {
    const intent = detectCommandIntent(text, isPlatformInternalId(chatId));
    if (intent?.kind === 'llm') {
      await handleLlmCommand(chatId, formatted);
      return 'handled';
    }
  }
  return 'continue';
}

export async function silenceNonConversationalBot(
  chatId: number,
  formatted: FormattedMessage,
  botIdentity: { uid: number; username: string; nicknames: string[] },
): Promise<boolean> {
  if (!formatted.isBot || Number(formatted.uid ?? 0) === botIdentity.uid || chatId >= 0) return false;
  try {
    const { decideBotMessage } = await import('../bot/handlers/meta-bot-gate.js');
    const verdict = decideBotMessage(
      formatted,
      botIdentity,
      (message) => {
        try {
          return classifyBotMessage(message, {});
        } catch {
          return 'unknown';
        }
      },
      {
        classifierEnabled: env().BOT_CLASSIFIER_ENABLED === true,
        denoiseEnabled: env().BOT_DENOISE_ENABLED === true,
      },
    );
    if (verdict === 'ignore-structural') {
      logger.info({ chatId, bot: formatted.username }, 'Meta path: bot 未称呼本喵，结构性忽略（不烧心流）');
      return true;
    }
    if (verdict === 'denoise-semantic') {
      logger.info({ chatId, bot: formatted.username }, 'Meta path: denoise silenced a non-conversational bot');
      return true;
    }
  } catch (err) {
    logger.debug({ err, chatId }, 'Meta path bot gate failed (non-critical)');
  }
  return false;
}

