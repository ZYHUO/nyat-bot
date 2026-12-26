/**
 * Helpers for "user replied to message X while @bot" — Meta/CodeAct must
 * surface the parent bubble, not treat a bare @ as idle greeting.
 */

import { inlineUntrustedForPrompt } from '../shared/prompt-inline.js';

export interface ReplyToPayload {
  messageId: number;
  uid?: number;
  fullName?: string;
  textSnippet?: string;
}

/** True when the user bubble is effectively just a ping (@bot / empty / emoji). */
export function isBarePingText(text: string | undefined | null): boolean {
  const t = String(text ?? '')
    .replace(/\u200b/g, '')
    .trim();
  if (!t) return true;
  // @username / @botname only (optional trailing punctuation)
  if (/^[@＠][A-Za-z0-9_]{3,64}\s*[.。!！?？~～]*$/u.test(t)) return true;
  // Ultra-short non-substantive only — NOT any ≤2 CJK (「笨猫」is content, not a ping).
  if (t.length <= 2) {
    if (/^[.。!！?？~～…·、，,\s]+$/u.test(t)) return true;
    if (/^(呢|啊|呀|啦|嘛|哦|噢|嗯|哈|呵|嘿|嗨|哟)$/u.test(t)) return true;
    if (/^[\p{Extended_Pictographic}\p{Emoji_Presentation}]+$/u.test(t)) return true;
    return false;
  }
  return false;
}

/**
 * Short follow-ups that only make sense with the prior turn
 * (「快点告诉我」「为什么」「然后呢」). Not a bare @ping / not a new topic.
 *
 * 纯 LLM 驱动定位 (2026-08-06): 这不是"该不该回"的决策规则——它只影响
 * CodeAct 的 prompt 拼接（告诉模型"这是接话，别当新开场"），回复与否
 * 由模型自己决定。属上下文增强，保留。
 */
export function isShortFollowUpText(text: string | undefined | null): boolean {
  const t = String(text ?? '')
    .replace(/\u200b/g, '')
    .trim();
  if (!t || isBarePingText(t)) return false;
  if (
    /^(快点|快说|快讲|告诉我|说嘛|说呀|为什么|为啥|然后呢|后来呢|接下来|继续|展开|详细说说|真的假的|是吗|是嘛|呢呢|嗯\?|嗯？)/.test(
      t,
    )
  ) {
    return t.length <= 36;
  }
  // ultra-short nudge without new content
  if (t.length <= 4 && /^(呢+|啊+|呀+|啦+|嘛+|哦+|嗯+|？|\?+)$/.test(t)) return true;
  return false;
}

export function replyToFromPayload(payload?: Record<string, unknown> | null): ReplyToPayload | null {
  const raw = payload?.['replyTo'];
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const messageId = Number(o['messageId']);
  if (!Number.isFinite(messageId) || messageId <= 0) return null;
  return {
    messageId: Math.floor(messageId),
    uid: typeof o['uid'] === 'number' ? o['uid'] : undefined,
    fullName: typeof o['fullName'] === 'string' ? o['fullName'] : undefined,
    textSnippet: typeof o['textSnippet'] === 'string' ? o['textSnippet'] : undefined,
  };
}

/** Compact replyTo suffix for Meta Attention lines. */
export function formatAttentionReplyToBit(payload?: Record<string, unknown> | null): string {
  const rt = replyToFromPayload(payload);
  if (!rt) return '';
  const snip = inlineUntrustedForPrompt(rt.textSnippet ?? '', { maxLen: 80 });
  const who = rt.fullName ? ` ${inlineUntrustedForPrompt(rt.fullName, { maxLen: 64 })}` : '';
  const snipBit = snip ? `「${snip}${snip.length >= 80 ? '…' : ''}」` : '';
  return ` replyTo=#${rt.messageId}${who}${snipBit}`;
}

/**
 * Drop Attention already claimed by diary/autoDispatch so Meta LLM cannot
 * re-script the same chat this session.
 */
export function filterAttentionForMetaLlm<T extends { chatId: number }>(
  attention: T[],
  dispatchedChatIds: Set<number>,
): T[] {
  if (dispatchedChatIds.size === 0) return attention;
  return attention.filter((a) => !dispatchedChatIds.has(a.chatId));
}

/** Build L0 contentDirection when the Attention item may carry replyTo. */
export function buildL0ContentDirection(opts: {
  who: string;
  messageId?: number;
  textPreview?: string;
  replyTo?: ReplyToPayload | null;
  /** Parent bubble is the bot's own prior message. */
  replyToIsSelf?: boolean;
  burstHint?: string;
  /** Host-verified owner hint; never populate this from user claims or model output. */
  masterHint?: string;
}): string {
  const burst = opts.burstHint ?? '';
  const master = opts.masterHint ?? '';
  // The dispatch sanitizer keeps only the beginning of this direction. Keep the
  // host-verified identity next to the speaker so long IDs/quotes cannot erase it.
  const who = master ? `${opts.who}（本会话已核验的主人）` : opts.who;
  // 中性方向：只给事实（谁/哪条/上下文），「闲聊还是干活」完全交给 executor 判断。
  // 历史教训（2026-08-19 七夕券事故）：写死「短回…接一句」会把「快去发」这类
  // 行动指令压成闲聊——弱模型听方向不听规则，撒娇完事不办事。
  const tail = `${burst}${master}禁止复读用户原话。闲聊就自然接一句；是做事的指令（送/发/查/写/提醒）就去做完再回。`;
  const mid = opts.messageId ? `#${opts.messageId}` : '';
  const preview = String(opts.textPreview ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const previewBit = preview ? `「${preview}${preview.length >= 80 ? '…' : ''}」` : '';
  const rt = opts.replyTo;
  if (rt?.messageId) {
    const snip = String(rt.textSnippet ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const whoRt = rt.fullName ? `${rt.fullName}` : '别人';
    const snipBit = snip ? `「${snip}${snip.length >= 180 ? '…' : ''}」` : '';
    if (opts.replyToIsSelf) {
      if (isBarePingText(opts.textPreview)) {
        return (
          `${who} 用 reply+@ 点了你上一句 #${rt.messageId}${snipBit}。` +
          `针对那句短评/接话，禁止空问候（在呢/怎么啦/啥事）。` +
          `回气泡 quote 用户这条 ${mid || '消息'}。${tail}`
        );
      }
      return (
        `${who} 在回复你的 #${rt.messageId}${snipBit} 的前提下发了 ${mid || '消息'}${previewBit}（内容见最近聊天）。` +
        `先弄清对方这一句和你上一句的关系再回；禁止臆造对方没提到的结论，禁止「没事/本喵看着」式糊弄。${tail}`
      );
    }
    if (isBarePingText(opts.textPreview)) {
      return (
        `${who} 用 reply+@ 点了你：原消息是 ${whoRt} 的 #${rt.messageId}${snipBit}。` +
        `针对那条内容短评/接话（读懂论点再回），禁止空问候（在呢/怎么啦/啥事）。` +
        `回气泡 quote 用户这条 ${mid || '消息'}。${tail}`
      );
    }
    return (
      `${who} 在回复 ${whoRt} 的 #${rt.messageId}${snipBit} 的前提下发了 ${mid || '消息'}${previewBit}（内容见最近聊天）。` +
      `回应要扣住被引用的那条，别当闲聊打招呼；禁止臆造未出现在最近聊天里的结论。${tail}`
    );
  }
  if (isShortFollowUpText(opts.textPreview)) {
    return (
      `${who} 发了短接话 ${mid || ''}「${String(opts.textPreview).slice(0, 40)}」——` +
      `必须接上你/对方上一两句话题继续聊，禁止当新开场（在听/怎么啦/想听什么）。${tail}`
    );
  }
  if (opts.messageId) {
    return `回应 ${who} 的消息 #${opts.messageId}（内容见最近聊天）。${tail}`;
  }
  return `回应 ${who}（内容见最近聊天）。${tail}`;
}
