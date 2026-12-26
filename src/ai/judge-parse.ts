// ────────────────────────────────────────
// 旧 judge 响应解析器（从已退役的 pipeline/judge/micro.ts 迁移）
// ────────────────────────────────────────
//
// 仍然被 tests/unit/ai/fallback.test.ts 作为纯函数契约测试。
// 生产判定已改走 judge-substrate.ts；这里只保留解析行为，不重新引入
// microJudge 或旧 Judge 主链。

import { resolveReplyPath } from '../shared/types.js';
import type { JudgeAction, ReplyPath } from '../shared/types.js';

const VALID_ACTIONS = new Set(['REPLY', 'IGNORE', 'REJECT'] as const);
type RawJudgeAction = 'REPLY' | 'IGNORE' | 'REJECT';
const VALID_REPLY_PATHS = new Set<ReplyPath>(['direct', 'planned']);

function parseReplyPath(raw: unknown): ReplyPath | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.toLowerCase();
  if (!VALID_REPLY_PATHS.has(normalized as ReplyPath)) return undefined;
  return normalized as ReplyPath;
}

function normalizeJudgeDecision(
  actionRaw: string,
  replyPath?: ReplyPath,
): { action: JudgeAction; replyPath?: ReplyPath } | null {
  const normalizedAction = actionRaw.toUpperCase();
  // Legacy tier actions (REPLY_PRO / REPLY_MAX): model may still emit them from a cached prompt.
  // Tier system removed — degrade gracefully to plain REPLY instead of parse failure.
  if (normalizedAction === 'REPLY_PRO' || normalizedAction === 'REPLY_MAX') {
    return {
      action: 'REPLY',
      replyPath: 'planned',
    };
  }

  if (!VALID_ACTIONS.has(normalizedAction as RawJudgeAction)) {
    return null;
  }

  const action = normalizedAction as JudgeAction;
  return {
    action,
    replyPath: resolveReplyPath(action, replyPath),
  };
}

export function parseJudgeAction(raw: string): { action: JudgeAction; replyPath?: ReplyPath; confidence: number; reasoning: string } | null {
  // Strip markdown code blocks + reasoning 模型的 thinking 块。
  let cleaned = (raw ?? '').trim();
  cleaned = cleaned
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/^[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Try JSON parse first
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const action = (parsed['action'] ?? parsed['ACTION']) as string | undefined;
    if (action) {
      const replyPath = parseReplyPath(parsed['replyPath'] ?? parsed['reply_path'] ?? parsed['REPLY_PATH']);
      const decision = normalizeJudgeDecision(action, replyPath);
      if (!decision) return null;
      return {
        action: decision.action,
        replyPath: decision.replyPath,
        confidence: typeof parsed['confidence'] === 'number' ? parsed['confidence'] : 0.5,
        reasoning: typeof parsed['reasoning'] === 'string' ? parsed['reasoning'] : '',
      };
    }
  } catch {
    // not valid JSON
  }

  // Try regex for {"ACTION": "REPLY"} style
  const jsonMatch = cleaned.match(/"(?:action|ACTION)"\s*:\s*"(REPLY_MAX|REPLY_PRO|REPLY|IGNORE|REJECT)"/i);
  if (jsonMatch?.[1]) {
    const replyPathMatch = cleaned.match(/"(?:replyPath|reply_path|REPLY_PATH)"\s*:\s*"(direct|planned)"/i);
    const decision = normalizeJudgeDecision(
      jsonMatch[1],
      parseReplyPath(replyPathMatch?.[1]),
    );
    if (!decision) return null;
    return {
      action: decision.action,
      replyPath: decision.replyPath,
      confidence: 0.5,
      reasoning: '',
    };
  }

  // Try keyword extraction
  const upper = cleaned.toUpperCase();
  for (const kw of ['REPLY_MAX', 'REPLY_PRO', 'REPLY', 'IGNORE', 'REJECT'] as const) {
    if (upper.includes(kw)) {
      const decision = normalizeJudgeDecision(kw);
      if (!decision) return null;
      return {
        action: decision.action,
        replyPath: decision.replyPath,
        confidence: 0.3,
        reasoning: '',
      };
    }
  }

  return null;
}
