// ────────────────────────────────────────
// Dream journal — first-person diary (CGM dream-journal analogue)
// Model decides WRITE/SKIP; multiple entries per day OK (append).
// Preferred slots: morning wake / bedtime (also hooked from sleep-cycle).
// Grounded in real Redis chat ctx — no fabrication.
//
// 2026-09-21：第三档 `free`（随手）从"代码里有、配置上走不到"变成真能用。
// 之前默认两个 cron 槽都落在 morning/bedtime 窗口里，free 从未触发，而且它的
// 语气指引是空的——所以用户看到的只有早晚两篇日记，没有随笔记。现在：
//   · slotGuidance() 给三档各自的样子（随手档明确"不是日记、可以只有两三句"）
//   · .env 的 DREAM_JOURNAL_CRON 加了 04:00 UTC（上海 12:00）那个 free 槽
// ────────────────────────────────────────

import { mkdir, writeFile, readFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { callWithFallback } from '../ai/fallback.js';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { getGlobalState } from '../meta/global-state.js';
import { sendMessage } from '../bot/sender/telegram.js';
import { getBot } from '../bot/bot.js';
import type { FormattedMessage } from '../shared/types.js';
import { digestBelongsToChat, isDigestSourceChatId } from '../meta/digest-scope.js';
import type { DigestReadScope } from '../meta/digest-scope.js';
import { effectiveJournalConfig } from '../admin/business-config.js';
import { commitChannelPost, holdChannelAccounting, releaseChannelPost, reserveChannelPost } from './channel-chat.js';
import type { ChannelReservationResult } from './channel-chat.js';
import { deliveryFailureStatus } from '../shared/delivery-result.js';
import { isPlatformInternalId } from '../platform/identity-store.js';

export type DreamSlot = 'morning' | 'bedtime' | 'free';

class DreamJournalAccountingError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'dream_journal_accounting_failed', { cause });
    this.name = 'DreamJournalAccountingError';
  }
}

async function holdJournalAccounting(...args: Parameters<typeof holdChannelAccounting>): Promise<void> {
  try { await holdChannelAccounting(...args); }
  catch (error) { throw new DreamJournalAccountingError(error); }
}

function todayStamp(d = new Date()): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(d);
}

function shanghaiClock(d = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/** Shanghai calendar-day start as unix seconds (CST, no DST). */
function shanghaiDayStartSec(day = todayStamp()): number {
  return Math.floor(new Date(`${day}T00:00:00+08:00`).getTime() / 1000);
}

/** Normalize channel/supergroup ids: 1234567890 → -1001234567890 */
export function normalizeJournalChatId(raw: number): number {
  if (!raw || !Number.isFinite(raw)) return 0;
  if (raw < 0) return raw;
  return Number(`-100${raw}`);
}

/** Look up channel/supergroup username via Telegram getChat — no invite needed. */
export async function resolveJournalChatLink(chatId = normalizeJournalChatId(env().DREAM_JOURNAL_CHAT_ID)): Promise<string | null> {
  try {
    if (chatId === 0 || isPlatformInternalId(chatId)) return null;
    const bot = getBot();
    const info = await bot.api.getChat(chatId);
    if ('username' in info && info.username) return `https://t.me/${info.username}`;
    if ('invite_link' in info && info.invite_link) return String(info.invite_link);
    logger.warn({ chatId, fields: Object.keys(info) }, 'resolveJournalChatLink: no username or invite_link');
    return null;
  } catch (err) {
    logger.warn({ err }, 'resolveJournalChatLink: getChat failed');
    return null;
  }
}

/** Resolve both the display link and the numeric chatId for telegram.sendToChat. */
export async function getJournalChannelInfo(scope?: DigestReadScope): Promise<{ link: string; chatId: number } | null> {
  if (scope) {
    const config = effectiveJournalConfig(scope.sourceChatId);
    if (!config.settings.enabled || !config.settings.publishToSource) return null;
  }
  const chatId = scope?.sourceChatId ?? normalizeJournalChatId(env().DREAM_JOURNAL_CHAT_ID);
  if (chatId === 0) return null;
  const link = await resolveJournalChatLink(chatId);
  if (!link) return null;
  return { link, chatId };
}

/** Omitting the scope returns the legacy archive path, never an automatic reader. */
export function dreamJournalPath(day?: string, scope?: DigestReadScope): string {
  const dir = env().DREAM_JOURNAL_DIR;
  if (scope) {
    if (!isDigestSourceChatId(scope.sourceChatId)) throw new Error('invalid journal source');
    return join(dir, 'scoped', String(scope.sourceChatId), `${day ?? todayStamp()}.md`);
  }
  return join(dir, `${day ?? todayStamp()}.md`);
}

function journalSourceHeader(sourceChatId: number): string {
  return `<!-- nyatbot-journal-source:v1:${sourceChatId} -->`;
}

/** Unknown/legacy provenance is preserved on disk, but is never a prompt source. */
function scopedJournalBody(document: string, sourceChatId: number): string | null {
  const header = journalSourceHeader(sourceChatId);
  if (!document.startsWith(`${header}\n`)) return null;
  return document.slice(header.length + 1);
}

/** Only internal cron/sleep callers omit scope; their default is the master's DM. */
function resolveJournalSource(sourceChatId: number | undefined): number | undefined {
  if (sourceChatId !== undefined) return isDigestSourceChatId(sourceChatId) ? sourceChatId : undefined;
  const master = env().MASTER_UID;
  return isDigestSourceChatId(master) && master > 0 ? master : undefined;
}

function formatEvidenceLine(m: FormattedMessage): string {
  const who =
    m.role === 'assistant'
      ? '本喵'
      : (m.fullName || m.username || (m.uid > 0 ? `uid:${m.uid}` : 'someone'));
  const text = String(m.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return text ? `- ${who}: ${text}` : '';
}

async function loadChatEvidence(day: string, sourceChatId: number): Promise<{ text: string; msgCount: number }> {
  const dayStart = shanghaiDayStartSec(day);
  const { getRecent } = await import('../pipeline/context/manager.js');
  const chunks: string[] = [];
  let msgCount = 0;

  for (const chatId of [sourceChatId]) {
    let msgs: FormattedMessage[] = [];
    try {
      msgs = await getRecent(chatId, 60);
    } catch {
      continue;
    }
    const today = msgs.filter((m) => (m.timestamp ?? 0) >= dayStart);
    // Only use today's messages as evidence — stale/prior-day chats fed under
    // a "today" label let the model write about non-today events as if they
    // happened today. If no fresh messages, this chat contributes no evidence.
    const pick = today.slice(-30);
    const lines = pick.map(formatEvidenceLine).filter(Boolean);
    if (!lines.length) continue;
    msgCount += lines.length;
    const label = chatId > 0 ? `私聊 ${chatId}` : `群 ${chatId}`;
    chunks.push(`### ${label}\n${lines.join('\n')}`);
  }

  return {
    text: chunks.join('\n\n') || '(今日无可用聊天记录)',
    msgCount,
  };
}

async function loadDigestContext(sourceChatId: number): Promise<string> {
  const local = getGlobalState()
    .recentDigests(20, { sourceChatId })
    .filter((d) => digestBelongsToChat(d.sourceChatId, sourceChatId))
    .map((d) => `- ${new Date(d.at).toISOString()} ${d.text}`)
    .join('\n');
  try {
    const { getRedis } = await import('../db/redis.js');
    const raw = await getRedis().lrange('xxb:meta:digests', 0, 19);
    const fromRedis = raw
      .map((r) => {
        try {
          const o = JSON.parse(r) as { at?: number; text?: string; sourceChatId?: number };
          if (!digestBelongsToChat(o.sourceChatId, sourceChatId) || typeof o.text !== 'string') return '';
          return `- ${o.at ? new Date(o.at).toISOString() : '?'} ${o.text.slice(0, 2000)}`;
        } catch {
          return '';
        }
      })
      .filter(Boolean)
      .join('\n');
    return [local, fromRedis].filter(Boolean).join('\n') || '(无)';
  } catch {
    return local || '(无)';
  }
}

const DIARY_SYSTEM = `你是啾咪囝，决定要不要写一段日记，以及写什么。第一人称「本喵」。短段、有情绪、不是工作汇报。

输出格式（严格，违反则作废）：
- 第一行只能是：WRITE 或 SKIP（可跟空格+短原因，如 SKIP 没什么新事）
- 若 WRITE：空一行后写本段 markdown 正文（不要代码块，不要重复已有段落）
- 一次输出，直接给最终版。禁止输出思考过程、自我检查、草稿对比、规则复述。
- 禁止出现「等下」「再精简」「检查规则」「会不会太长」「再顺一遍」等元评论。
- 禁止多次 WRITE——只输出一次 WRITE + 一段正文。

硬规则：
1. 只能写「真实聊天记录」里出现过的人、事、话题、情绪；没有的一律不写。
2. 禁止虚构剧情/外号/礼物。
3. Meta digests 不可当事实。
4. 一天可以写多段；已有段落不要整篇重写，只追加新感受。
5. 早上偏「醒来碎碎念/昨晚余温」；睡前偏「收一天/困了」；没素材就 SKIP。
6. 记录很少 → 宁可 SKIP 或写两三句，不要凑字数。`;

function slotLabel(slot: DreamSlot): string {
  if (slot === 'morning') return '起床/早上';
  if (slot === 'bedtime') return '睡前';
  return '随手';
}

/**
 * 时段专属的语气指引。
 *
 * 2026-09-21 之前只有 morning/bedtime 有指引，`free` 那一档是空的——而生产里
 * `free` **一次都没触发过**：DREAM_JOURNAL_CRON 默认两个槽（23:00/15:00 UTC）
 * 落在上海 07:00 和 23:00，按 inferDreamSlot() 分别算 morning 和 bedtime。
 * 代码里有"随手记一段"的能力，配置上却永远走不到，用户看到的就只有早晚两篇日记。
 *
 * 所以这里给 free 补上它自己的样子：不是"收一天"，是**当下这一下**——
 * 刷群刷到的一个梗、被怼了一句、蹲到某个更新、突然想起某个人。可以只有两三句。
 */
function slotGuidance(slot: DreamSlot): string {
  if (slot === 'morning') {
    return '这是早上那一篇：醒来碎碎念、昨晚余温、眼皮还沉着的那种语气。';
  }
  if (slot === 'bedtime') {
    return '这是睡前那一篇：收一天、困了、跟群友告别的语气。';
  }
  return (
    '这是**随手**那一篇，不是日记：写当下这一下的事——刚刷到的一个梗、被怼了一句、' +
    '蹲到某个更新、突然想起某个人、听到一首歌。可以只有两三句，不用开头不用收尾，' +
    '别写成"今天总体来说"。没素材就 SKIP，别为了凑一段把早/晚写过的再概括一遍。'
  );
}

function stripDiaryFences(raw: string): string {
  let s = (raw || '').trim();
  // Whole-response fence, or leading/trailing fences from chatty models.
  if (/^```/.test(s)) {
    s = s.replace(/^```(?:markdown|md|text|diary)?\s*/i, '');
    s = s.replace(/\s*```\s*$/i, '');
  }
  return s.trim();
}

function normalizeDiaryHeaderLine(line: string): string {
  return line
    .trim()
    .replace(/^[*_`"'「『【（(]+/, '')
    .replace(/[*_`"'」』】）)]+$/, '')
    .replace(/^#+\s*/, '')
    .trim();
}

/**
 * Strip meta-commentary lines the model emits when thinking out loud
 * (self-correction, rule-checking, draft comparison). These are not diary
 * content — they're the model's internal monologue leaking into output.
 */
function stripMetaCommentary(body: string): string {
  const lines = body.split(/\r?\n/);
  const cleaned: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // Stop at a second WRITE header (shouldn't happen after our fix, but be safe)
    if (/^(WRITE|SKIP)\b/i.test(trimmed)) break;
    // Skip meta-commentary patterns (Chinese self-correction / rule-checking)
    if (
      /^(等下|哦等下|对了[，,]?|对[，,]|哦对[，,]?|再精简|再顺|检查规则|会不会太|或者再|这样行|那个)/.test(trimmed) ||
      /(?:再精简|再顺一遍|检查规则|会不会太长|会不会太啰嗦|代码块|重复已有|规则复述|草稿|第一行是WRITE|没有虚构|符合.*人设|没有和.*重复)/.test(trimmed) ||
      // Lines that are clearly about the writing process, not diary content
      /^(对[，,]这个|对[，,]这个是新的|等下检查|等下再顺|等下会不会)/.test(trimmed)
    ) {
      continue; // skip this line
    }
    cleaned.push(line);
  }
  // Trim trailing empty lines
  while (cleaned.length > 0 && !cleaned[cleaned.length - 1]!.trim()) {
    cleaned.pop();
  }
  return cleaned.join('\n').trim();
}

/**
 * Parse WRITE/SKIP decision. Tolerates fences, bold, leading chatter,
 * and WRITE/SKIP not on the absolute first line (common with summarize models).
 *
 * Robust against models that output multiple WRITE drafts with meta-commentary:
 * finds the LAST WRITE (model's final attempt) and strips self-correction lines.
 */
export function parseDiaryDecision(raw: string): {
  action: 'WRITE' | 'SKIP';
  body: string;
  reason: string;
} {
  const text = stripDiaryFences(raw);
  if (!text) return { action: 'SKIP', body: '', reason: 'empty_output' };

  const lines = text.split(/\r?\n/);

  // Pass 1: scan entire output for all WRITE/SKIP lines (not just first 16).
  // Models that think out loud may have WRITE on line 5, then again on line 15.
  const writeIdxs: number[] = [];
  let skipIdx = -1;
  let skipReason = '';

  for (let i = 0; i < lines.length; i++) {
    const line = normalizeDiaryHeaderLine(lines[i] ?? '');
    if (!line) continue;
    const m = line.match(/^(WRITE|SKIP)(?:\s*[:：\-—]\s*|\s+|$)(.*)$/i);
    if (m?.[1]) {
      if (m[1].toUpperCase() === 'WRITE') {
        writeIdxs.push(i);
      } else {
        // SKIP — but only honor it if no WRITE found yet
        if (writeIdxs.length === 0 && skipIdx < 0) {
          skipIdx = i;
          skipReason = (m[2] || '').trim();
        }
      }
      continue;
    }
    // Chinese skip without English keyword — only if no WRITE found yet
    if (writeIdxs.length === 0 && skipIdx < 0 &&
        /(?:跳过|不写了?|没空写|没什么好写|没啥好写|不硬编|就不写了?|不想写|算了不写)/.test(line)) {
      return { action: 'SKIP', body: '', reason: line.slice(0, 80) };
    }
  }

  // Pass 2: if we found WRITE lines, use the LAST one (model's final version).
  // Walk backwards from the last WRITE in case it's truncated (too short or no ending punctuation).
  for (let j = writeIdxs.length - 1; j >= 0; j--) {
    const wIdx = writeIdxs[j]!;
    const nextWrite = j < writeIdxs.length - 1 ? writeIdxs[j + 1]! : lines.length;
    const bodyRaw = lines
      .slice(wIdx + 1, nextWrite)
      .join('\n')
      .trim()
      .replace(/^```(?:markdown|md|text)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .trim();
    const body = stripMetaCommentary(bodyRaw);
    // 完整句子（带句末标点）≥5 字符即有效；无标点的短残片才可能是 max_tokens 截断。
    const endsWithPunctuation = /[。！？!?.…]"?」?）?\]?$/.test(body);
    const bodyComplete = body.length >= 15 || (body.length >= 5 && endsWithPunctuation);
    if (bodyComplete) {
      // Check for truncation: if body doesn't end with sentence punctuation
      // and there are more WRITE attempts to try, prefer the previous one.
      if (!endsWithPunctuation && j > 0) {
        // Likely truncated by max_tokens — try previous WRITE
        continue;
      }
      return {
        action: 'WRITE',
        body,
        reason: writeIdxs.length > 1 ? `last_of_${writeIdxs.length}` : '',
      };
    }
    // This WRITE's body is too short (likely truncated) — try previous WRITE
  }

  // Pass 3: no usable WRITE body — check SKIP
  if (skipIdx >= 0) {
    return { action: 'SKIP', body: '', reason: skipReason };
  }

  // Pass 4: implicit_write — model forgot the header but wrote diary content.
  // Only trigger if no WRITE was found at all (WRITE with empty body ≠ implicit).
  if (writeIdxs.length === 0) {
    const looksLikeSkipSentence = /(?:没什么.*写|没啥.*写|不写了?|不想写|没素材|没空|算了|跳过|不硬编)/.test(text);
    if (text.length >= 40 && /本喵|今天|群里/.test(text) && !looksLikeSkipSentence) {
      const cleaned = stripMetaCommentary(text);
      if (cleaned.length >= 15) {
        return { action: 'WRITE', body: cleaned, reason: 'implicit_write' };
      }
    }
  }
  return { action: 'SKIP', body: '', reason: 'unparsed' };
}

export type DreamJournalRunResult = {
  path: string | null;
  reason: string;
  channelPublished?: boolean;
  channelId?: number;
  channelMessageId?: number;
  channelSkipReason?: string;
};

interface DreamJournalOptions {
  slot?: DreamSlot;
  sourceChatId?: number;
  /** Trusted background caller only; never enable for user/Meta APIs. */
  includeGroupTopics?: boolean;
}

const journalInFlight = new Set<number>();

async function runDreamJournalInner(opts?: DreamJournalOptions): Promise<DreamJournalRunResult> {
  const sourceChatId = resolveJournalSource(opts?.sourceChatId);
  if (sourceChatId === undefined) return { path: null, reason: 'missing_source_chat' };
  if (journalInFlight.has(sourceChatId)) return { path: null, reason: 'in_flight' };
  journalInFlight.add(sourceChatId);
  try {
    const groupTopicMode = env().DREAM_JOURNAL_GROUP_TOPICS === true;
    const groupTopics = opts?.includeGroupTopics === true && groupTopicMode && sourceChatId === env().MASTER_UID
      ? await import('./journal-group-topics.js').then(({ listJournalGroupTopics }) => listJournalGroupTopics(
        shanghaiDayStartSec(todayStamp()), Math.floor(Date.now() / 1000), normalizeJournalChatId(env().DREAM_JOURNAL_CHAT_ID),
      )).catch(() => [] as string[]) : [];
    if (groupTopics.length > 0) {
      // Group-topic output is channel-safe and intentionally excludes private
      // evidence. Run it as a companion, never as a replacement for the scoped
      // private journal. Accounting failures are not optional: run the private
      // journal, then surface them so the channel gate cannot silently reopen.
      let companionAccountingError: DreamJournalAccountingError | undefined;
      try {
        await runDreamJournalAttempt({ ...opts, sourceChatId }, groupTopics, false);
      } catch (err) {
        if (err instanceof DreamJournalAccountingError) companionAccountingError = err;
        else logger.warn({ err, sourceChatId }, 'Optional dream-journal group companion failed; continuing private journal');
      }
      const privateResult = await runDreamJournalAttempt({ ...opts, sourceChatId }, [], true);
      if (companionAccountingError) throw companionAccountingError;
      return privateResult;
    }
    return await runDreamJournalAttempt({ ...opts, sourceChatId }, [], groupTopicMode);
  } finally {
    journalInFlight.delete(sourceChatId);
  }
}

async function runDreamJournalAttempt(
  opts: DreamJournalOptions | undefined,
  groupTopics: string[],
  suppressConfiguredChannelPublish: boolean,
): Promise<DreamJournalRunResult> {
  const slot: DreamSlot = opts?.slot ?? 'free';
  const sourceChatId = resolveJournalSource(opts?.sourceChatId);
  if (sourceChatId === undefined) return { path: null, reason: 'missing_source_chat' };
  const config = effectiveJournalConfig(sourceChatId);
  if (!config.settings.enabled) return { path: null, reason: 'disabled' };
  const day = todayStamp();
  const clock = shanghaiClock();
  const fromTopics = groupTopics.length > 0;
  // The channel journal is not private-chat memory, even on later manual calls or opt-out.
  const outPath = fromTopics ? join(env().DREAM_JOURNAL_DIR, 'group-topics', `${day}.md`)
    : dreamJournalPath(day, { sourceChatId });
  const header = fromTopics ? '<!-- nyatbot-journal-group-topics:v1 -->' : journalSourceHeader(sourceChatId);
  await mkdir(dirname(outPath), { recursive: true });
  const [evidence, digests] = fromTopics ? [{ text: '', msgCount: 0 }, '']
    : await Promise.all([loadChatEvidence(day, sourceChatId), loadDigestContext(sourceChatId)]);
  const groupContext = groupTopics.length ? `
## 今日群聊话题类别（无原文、无群名）
${groupTopics.join('、')}
可以自行挑选其中一个或几个，写本喵对话题的感受，也可以不用。只能写话题本身，不得把类别展开
成具体人物、群名、原话、谁做了什么等未经证实的细节，也不要把它写成私聊中发生的事。
` : '';

  let existing = '';
  try {
    const document = await readFile(outPath, 'utf8');
    if (!document.startsWith(`${header}\n`)) return { path: null, reason: 'unverified_existing_source' };
    existing = document.slice(header.length + 1);
  } catch {
    existing = '';
  }

  if (evidence.msgCount === 0 && !existing && !fromTopics) {
    logger.info({ day, slot }, 'Dream journal: no evidence, skip');
    return { path: null, reason: 'no_evidence' };
  }

  let rawOut: string;
  try {
    const result = await callWithFallback({
      usage: env().DREAM_JOURNAL_USAGE,
      messages: [
        { role: 'system', content: DIARY_SYSTEM + (groupContext
          ? '\n可把单独列出的匿名话题类别作为随笔灵感；它们只证明有这些话题，不能推断具体人或事。' : '') },
        {
          role: 'user',
          content: `日期: ${day}（上海）现在 ${clock}
时段: ${slotLabel(slot)}（${slot}）
${slotGuidance(slot)}
偏好此时写，但你可以 SKIP。
今日已有日记段落数: ${(existing.match(/^## /gm) ?? []).length}
${fromTopics ? groupContext : `
来源会话: ${sourceChatId}（以下聊天记录只来自本会话）
## 本会话聊天记录（具体事实的唯一来源，共 ${evidence.msgCount} 条）
${evidence.text.slice(0, 12000)}

## Meta digests（仅供参考，不可当事实）
${digests}`}

## 已有日记（勿重复；可衔接情绪）
${existing.slice(0, 2500) || '(空)'}

请输出 WRITE/SKIP；若 WRITE 只写本段新内容。`,
        },
      ],
      maxTokens: 1200,
      temperature: 0.55,
      rejectEmpty: true,
    });
    rawOut = (result.content ?? '').trim();
    logger.info(
      { day, slot, label: result.label, model: result.model, chars: rawOut.length, groupTopicCount: groupTopics.length },
      'Dream journal LLM ok',
    );
  } catch (err) {
    logger.warn({ err, slot }, 'Dream journal LLM failed');
    return { path: null, reason: 'llm_failed' };
  }

  const decided = parseDiaryDecision(rawOut);
  if (decided.action === 'SKIP') {
    const reason = decided.reason || 'model_skip';
    logger.info(
      {
        day,
        slot,
        reason,
        rawPreview: reason === 'unparsed' || reason === 'empty_output' ? rawOut.slice(0, 240) : undefined,
      },
      'Dream journal skipped by model',
    );
    return { path: null, reason: reason === 'unparsed' || reason === 'empty_output' ? reason : `skip:${reason}` };
  }

  const body = decided.body.trim();
  if (body.length < 15) {
    logger.info(
      { day, slot, len: body.length, rawPreview: rawOut.slice(0, 240) },
      'Dream journal WRITE too short, skip',
    );
    return { path: null, reason: 'too_short' };
  }

  const heading = `## ${clock} · ${slotLabel(slot)}`;
  const chunk = `${heading}\n\n${body}\n`;
  const current = effectiveJournalConfig(sourceChatId);
  if (!current.settings.enabled || current.revision !== config.revision
    || (fromTopics && (!env().DREAM_JOURNAL_GROUP_TOPICS || env().MASTER_UID !== sourceChatId))) {
    return { path: null, reason: 'configuration_changed' };
  }
  if (!existing.trim()) {
    await writeFile(outPath, `${header}\n# ${day}\n\n${chunk}\n`, 'utf8');
  } else {
    const sep = existing.endsWith('\n') ? '\n' : '\n\n';
    await appendFile(outPath, `${sep}${chunk}\n`, 'utf8');
  }
  logger.info(
    { path: outPath, slot, chars: body.length, evidenceMsgs: evidence.msgCount },
    'Dream journal entry appended',
  );

  // Cross-path mutex: set the cooldown key after a successful write so that
  // the cron path (runDreamJournal → runDreamJournalInner) and the sleep-edge
  // force-write path also block a subsequent Meta nudge from double-writing.
  // Without this, three trigger paths (cron / sleep-edge / Meta nudge) have no
  // shared gate — the cooldown was only set by tryWriteDreamJournal (which cron
  // bypasses entirely) and was skipped by force:true (which sleep-edge uses).
  try {
    const { getRedis } = await import('../db/redis.js');
    const cdKey = `xxb:dream:meta-cd:${sourceChatId}:${day}:${slot}`;
    const cdSec = slot === 'free' ? 900 : 1800;
    await getRedis().set(cdKey, '1', 'EX', cdSec);
  } catch {
    /* non-critical — cooldown is best-effort */
  }

  const postText = `📔 ${day} ${clock}（${slotLabel(slot)}）\n\n${body.slice(0, 3500)}`;

  let channelPublished: boolean | undefined;
  let publishedChannelId: number | undefined;
  let channelMessageId: number | undefined;
  let channelSkipReason: string | undefined;

  const publish = effectiveJournalConfig(sourceChatId);
  const configuredChannelId = normalizeJournalChatId(env().DREAM_JOURNAL_CHAT_ID);
  const sourceIsConfiguredChannel = configuredChannelId !== 0 && sourceChatId === configuredChannelId;
  // The configured channel is always gated, even when deterministic publishing is off.
  const skipDirectSourcePublish = sourceIsConfiguredChannel;
  if (!fromTopics && !skipDirectSourcePublish && publish.settings.enabled && publish.settings.publishToSource && publish.revision === config.revision) {
    try {
      await sendMessage(sourceChatId, postText);
      logger.info({ channelId: sourceChatId, slot }, 'Dream journal posted to channel');
    } catch (err) {
      logger.warn({ err, channelId: sourceChatId }, 'Dream journal channel post failed');
    }
  }

  // 主人配置的确定性发布：把这一段发到 DREAM_JOURNAL_CHAT_ID 的频道。
  // 与上面的 publishToSource（只发回来源会话）是两条独立的路：来源是主人 DM
  // 时 publishToSource 不触发，日记就只落本地文件——2026-11-15 23:00 那篇就是
  // 这样没发出去的。这里与自主发言共用同一个原子频道预订，避免两条路径
  // 同时通过门禁；预订成功后发送，失败释放，成功提交计数。
  if (!suppressConfiguredChannelPublish && env().DREAM_JOURNAL_PUBLISH_CHANNEL === true
    && (!fromTopics || (env().DREAM_JOURNAL_GROUP_TOPICS && env().MASTER_UID === sourceChatId
      && publish.settings.enabled && publish.revision === config.revision))) {
    const channelId = configuredChannelId;
    if (channelId !== 0) {
      publishedChannelId = channelId;
      let reserved: ChannelReservationResult;
      try {
        reserved = await reserveChannelPost(Math.floor(Date.now() / 1000), {
          dailyMax: env().CHANNEL_CHAT_DAILY_MAX,
          minIntervalSec: env().CHANNEL_CHAT_MIN_INTERVAL_SEC,
        });
      } catch (err) {
        logger.warn({ err, channelId }, 'Dream journal channel reservation failed');
        return { path: outPath, reason: 'wrote', channelPublished: false, channelId, channelSkipReason: 'reservation_failed' };
      }
      if (!reserved.allowed) {
        channelPublished = false;
        channelSkipReason = reserved.reason;
        logger.info({ channelId, slot, reason: reserved.reason }, 'Dream journal channel publish skipped by channel gate');
      } else {
        let messageId = 0;
        try {
          messageId = await sendMessage(channelId, postText);
          logger.info({ channelId, slot }, 'Dream journal published to configured channel');
        } catch (err) {
          if (deliveryFailureStatus(err, true) === 'unknown') {
            await holdJournalAccounting(Math.floor(Date.now() / 1000), env().CHANNEL_CHAT_MIN_INTERVAL_SEC, 'ambiguous_delivery', reserved.reservation.token);
          } else {
            await releaseChannelPost(reserved.reservation.token).catch(() => {});
          }
          logger.warn({ err, channelId }, 'Dream journal channel publish failed');
          return { path: outPath, reason: 'wrote', channelPublished: false, channelId, channelSkipReason: 'send_failed' };
        }
        if (messageId) {
          channelPublished = true;
          channelMessageId = messageId;
          try {
            const ctxMod = await import('../pipeline/context/manager.js');
            if (typeof ctxMod.addAssistant === 'function') {
              await ctxMod.addAssistant(channelId, { textContent: postText, messageId });
            }
          } catch { /* non-critical */ }
          const committed = await commitChannelPost(reserved.reservation, Math.floor(Date.now() / 1000)).catch((err) => {
            logger.error({ err, channelId }, 'Confirmed dream-journal post accounting failed; keeping gate closed');
            return false;
          });
          if (!committed) {
            await holdJournalAccounting(Math.floor(Date.now() / 1000), env().CHANNEL_CHAT_MIN_INTERVAL_SEC, 'commit_failed', reserved.reservation.token);
            logger.error({ channelId }, 'Confirmed dream-journal post was not accounted; channel gate held closed');
          }
        } else {
          channelPublished = false;
          channelSkipReason = 'missing_receipt';
          await holdJournalAccounting(Math.floor(Date.now() / 1000), env().CHANNEL_CHAT_MIN_INTERVAL_SEC, 'missing_receipt', reserved.reservation.token);
        }
      }
    }
  }

  return {
    path: outPath,
    reason: 'wrote',
    ...(channelPublished !== undefined ? { channelPublished } : {}),
    ...(publishedChannelId !== undefined ? { channelId: publishedChannelId } : {}),
    ...(channelMessageId !== undefined ? { channelMessageId } : {}),
    ...(channelSkipReason !== undefined ? { channelSkipReason } : {}),
  };
}

export async function runDreamJournal(opts?: DreamJournalOptions): Promise<string | null> {
  return (await runDreamJournalInner(opts)).path;
}

/** Infer slot from Shanghai clock for generic cron ticks. */
export function inferDreamSlot(d = new Date()): DreamSlot {
  const [hh, mm] = shanghaiClock(d).split(':').map(Number);
  const minutes = (hh ?? 0) * 60 + (mm ?? 0);
  // 05:00–10:00 morning; 21:00–02:00 bedtime window
  if (minutes >= 5 * 60 && minutes < 10 * 60) return 'morning';
  if (minutes >= 21 * 60 || minutes < 2 * 60) return 'bedtime';
  return 'free';
}

export async function readRecentDreamSnippet(maxChars = 400, scope?: DigestReadScope): Promise<string | null> {
  if (!isDigestSourceChatId(scope?.sourceChatId)) return null;
  const limit = Math.max(0, Math.min(4000, Math.floor(maxChars) || 0));
  if (!limit) return null;
  try {
    const todayDoc = await readFile(dreamJournalPath(undefined, scope), 'utf8').catch(() => '');
    const today = scopedJournalBody(todayDoc, scope.sourceChatId)?.trim() ?? '';
    if (today.length > 30) return today.slice(0, limit);
    const y = new Date(Date.now() - 86400_000);
    const yPath = dreamJournalPath(todayStamp(y), scope);
    const yestDoc = await readFile(yPath, 'utf8').catch(() => '');
    const yest = scopedJournalBody(yestDoc, scope.sourceChatId)?.trim() ?? '';
    return yest.length > 30 ? yest.slice(0, limit) : null;
  } catch {
    return null;
  }
}

function normalizeSlot(raw?: string): DreamSlot {
  const s = String(raw ?? '').toLowerCase();
  if (s === 'morning' || s === 'bedtime' || s === 'free') return s;
  return inferDreamSlot();
}

/**
 * Soft nudge for Meta: inject Attention so the orchestrator can call journal.tryWrite.
 * Does not write the diary itself — cron remains the reliable backup writer.
 */
export async function nudgeMetaForDream(slot?: DreamSlot | string): Promise<boolean> {
  if (!env().DREAM_JOURNAL_ENABLED) return false;
  const resolved = normalizeSlot(slot);
  const master = env().MASTER_UID;
  const chatId = master > 0 ? master : 0;
  if (!chatId) {
    logger.debug({ slot: resolved }, 'Dream journal Meta nudge skipped (no chatId)');
    return false;
  }
  const hint =
    resolved === 'morning'
      ? '起床窗口：可 journal.tryWrite({slot:"morning"})；没素材就别写。不要为此 dispatch 群聊。'
      : resolved === 'bedtime'
        ? '睡前窗口：可 journal.tryWrite({slot:"bedtime"})；困了/没话说就 SKIP。不要为此 dispatch 群聊。'
        : '想写日记时可 journal.tryWrite({slot:"free"})。不要为此 dispatch 群聊。';
  try {
    const { getAttentionAccumulator } = await import('../meta/attention.js');
    await getAttentionAccumulator().ingestAsync({
      chatId,
      layer: 'L1',
      reason: `diary:${resolved}`,
      textPreview: hint,
      payload: { diarySlot: resolved },
    });
    logger.info({ chatId, slot: resolved }, 'Dream journal Meta Attention nudged');
    return true;
  } catch (err) {
    logger.debug({ err, slot: resolved }, 'Dream journal Meta nudge failed');
    return false;
  }
}

/** Meta/host entry: cooldown + runDreamJournal. */
export async function tryWriteDreamJournal(opts?: {
  slot?: DreamSlot | string;
  sourceChatId?: number;
  includeGroupTopics?: boolean;
  /** Skip Redis cooldown (cron/tests). */
  force?: boolean;
}): Promise<{
  wrote: boolean;
  path: string | null;
  slot: DreamSlot;
  reason?: string;
  channelPublished?: boolean;
  channelId?: number;
  channelMessageId?: number;
  channelSkipReason?: string;
}> {
  const slot = normalizeSlot(opts?.slot);
  const sourceChatId = resolveJournalSource(opts?.sourceChatId);
  if (sourceChatId === undefined) {
    return { wrote: false, path: null, slot, reason: 'missing_source_chat' };
  }
  if (!effectiveJournalConfig(sourceChatId).settings.enabled) {
    return { wrote: false, path: null, slot, reason: 'disabled' };
  }
  const day = todayStamp();
  const cdKey = `xxb:dream:meta-cd:${sourceChatId}:${day}:${slot}`;
  const cdSec = slot === 'free' ? 900 : 1800;

  if (!opts?.force) {
    try {
      const { getRedis } = await import('../db/redis.js');
      const ok = await getRedis().set(cdKey, '1', 'EX', cdSec, 'NX');
      if (ok !== 'OK') {
        return { wrote: false, path: null, slot, reason: 'cooldown' };
      }
    } catch {
      /* no redis → proceed */
    }
  }

  const result = await runDreamJournalInner({ slot, sourceChatId, includeGroupTopics: opts?.includeGroupTopics });
  return {
    wrote: !!result.path,
    path: result.path,
    slot,
    reason: result.reason,
    ...(result.channelPublished !== undefined ? { channelPublished: result.channelPublished } : {}),
    ...(result.channelId !== undefined ? { channelId: result.channelId } : {}),
    ...(result.channelMessageId !== undefined ? { channelMessageId: result.channelMessageId } : {}),
    ...(result.channelSkipReason !== undefined ? { channelSkipReason: result.channelSkipReason } : {}),
  };
}
