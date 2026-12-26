// ────────────────────────────────────────
// CodeAct 稳定 system 前缀的唯一构造入口
// ────────────────────────────────────────
//
// cache warmup 必须预热**真实任务逐字节相同**的 static 前缀，否则 ping 的是
// 另一条模型链或另一份 prompt，缓存命中不会发生（S09）。这里复用 executor
// 同一套组装函数：EXECUTOR_SYSTEM → 沙盒能力注记 → 能力过滤 → 能力说明。
// 只生成 static tier；per-chat 的 identity / recent / memory 绝不进入。

import { getSandboxCapability } from '../sandbox/terminal.js';
import { assembleCodeActPromptParts, codeActMethodsForChat } from './capability-prompt.js';
import { applySandboxAvailabilityNotes } from './sandbox-prompt.js';
import { EXECUTOR_SYSTEM } from './executor-system.js';

/**
 * 普通 Telegram 群/私聊（chatId < 0 且非平台内部 ID）走同一份能力集与同一段
 * 能力说明，因此这份前缀对它们逐字节一致；QQ 内部会话有自己的能力说明分支。
 */
export function buildCodeActStablePrefix(chatId = -1): string {
  const methods = codeActMethodsForChat(chatId);
  const base = applySandboxAvailabilityNotes(EXECUTOR_SYSTEM, getSandboxCapability());
  return assembleCodeActPromptParts({ base, methods, chatId }).stable;
}
