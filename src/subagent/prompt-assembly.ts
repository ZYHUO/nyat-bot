import type { ContextProvider } from '../context-engine/index.js';
import { staticText, ephemeralText, deltaText, volatileText } from '../context-engine/index.js';
import type { DispatchTask } from '../meta/types.js';
import { formatBeijingNowLine } from '../shared/beijing-time.js';
import { sanitizePromptGuidance } from '../shared/message-text.js';
import { buildJournalCapabilityNote, filterCodeActPromptParts } from './capability-prompt.js';
import type { PromptInputs } from './prompt-inputs.js';

export interface SubagentPromptAssemblyOptions {
  inputs: PromptInputs;
  task: DispatchTask;
  /** 已按本轮能力过滤的稳定策略。 */
  stableSystemPrompt: string;
  /** 已按本轮能力过滤的动态补充。 */
  dynamicSystemPrompt: string;
  qqAssigned: boolean;
  loopEnabled: boolean;
  segment: number;
  maxTurns: number;
  maxSegments: number;
  bannedWords: readonly string[];
  replyAnchor: number | undefined;
  /** 本轮可用 CodeAct 方法；提供时对最终 system 三段统一过滤（含 identity）。 */
  methods?: readonly string[];
}

export function buildSubagentPromptProviders(opts: SubagentPromptAssemblyOptions): ContextProvider[] {
  const {
    inputs, task, stableSystemPrompt, dynamicSystemPrompt, qqAssigned,
    loopEnabled, segment, maxTurns, maxSegments, bannedWords, replyAnchor, methods,
  } = opts;
  const {
    journal, journalChannelLink, scratchBlock, chatStyleLine, identity,
    masterBlock, recentCtx, permanent, roster, targetBlock, memoryBlock,
    selfStateLine, groundingBlock, relationshipBlock, workspaceBlock, learnedBlock,
  } = inputs;
  const contentDirection = sanitizePromptGuidance(task.contentDirection) || '短回';
  const toneGuidance = sanitizePromptGuidance(task.toneGuidance ?? '', 500);
  const parts = methods
    ? filterCodeActPromptParts({ stable: stableSystemPrompt, dynamic: dynamicSystemPrompt, identity }, methods)
    : { stable: stableSystemPrompt, dynamic: dynamicSystemPrompt, identity };

  return [
    staticText('sub-system', parts.stable
      + (qqAssigned ? '\n这是宿主绑定的 QQ 群内指派，只使用当前群的上下文。主人私聊不是群内消息来源，禁止复制私聊、借用私聊引用或另建长期跟进。可以安静结束；参与授权不要求每条消息都回应。' : '')),
    ephemeralText('sub-identity', parts.identity),
    ephemeralText('sub-identity-context', parts.dynamic),
    ephemeralText('sub-master', masterBlock),
    ephemeralText('sub-permanent', permanent ? `## 永久知识\n${permanent}` : ''),
    ephemeralText('sub-roster', roster ? `## 群成员\n${roster}` : ''),
    ephemeralText('sub-self', selfStateLine ? `## 当前状态\n${selfStateLine}` : ''),
    ephemeralText('sub-rel', relationshipBlock),
    ephemeralText('sub-learned', learnedBlock),
    ephemeralText('sub-style', chatStyleLine ? `## 本群风格\n${chatStyleLine}` : ''),
    ephemeralText('sub-ctx', recentCtx ? `## 最近聊天\n${recentCtx}` : ''),
    ephemeralText('sub-scratch', scratchBlock ? `${scratchBlock}` : ''),
    ephemeralText('sub-workspace', workspaceBlock ? `## 工作区快照\n${workspaceBlock}` : ''),
    ephemeralText('sub-grounding', groundingBlock ? `${groundingBlock}` : ''),
    ephemeralText('sub-memory', memoryBlock ? `## 相关往事(仅供参考,不是本轮要回的话)\n${memoryBlock}` : ''),
    ephemeralText('sub-mid-term', inputs.midTermMemory ? `## 本会话中期记忆\n${inputs.midTermMemory}` : ''),
    ephemeralText('sub-target', targetBlock),
    deltaText(
      'sub-direction',
      `## Task\nchatId=${task.chatId}\ncontentDirection=${JSON.stringify(contentDirection)}` +
        (toneGuidance ? `\ntoneGuidance=${JSON.stringify(toneGuidance)}` : '') +
        (task.quoteMessageIds?.length ? `\nquotes=${task.quoteMessageIds.join(',')}` : '') +
        (task.targetUserId ? `\ntargetUserId=${task.targetUserId}` : '') +
        (loopEnabled && segment > 0
          ? `\n[长时间任务续跑] 这是第 ${segment + 1} 段（每段最多 ${maxTurns} 轮）。上面有此前执行摘要。继续完成任务；本段结束时若未完成，系统会自动保存进度并在下段继续，你无需在段末强行收尾，但每完成一个里程碑就 sendText 汇报一次进展。`
          : '') +
        (loopEnabled && segment + 1 >= maxSegments
          ? `\n[硬性提醒] 这是最后一段。本段结束前必须收尾：sendFinal 总结做了什么/卡在哪/产出在哪，然后 runtime.endTask。`
          : '') +
        (replyAnchor && replyAnchor > 0
          ? `\n\n硬约束：telegram.sendText 的 replyTo 若传只能是本任务 quote #${replyAnchor}（当前 chatId=${task.chatId}）；传别的 #id（尤其是别的群的）会失败。省略 replyTo = 不引用（私聊群聊一样）——引用只在你真有指向时才用 #${replyAnchor}。禁止把刚才在别的群说过的话原样贴过来。`
          : '') +
        `\n\n交流原则：不要把工具调用或内部思考直接发给用户。只有真实发现、矛盾、路线变化、阻塞、需要用户决定或有价值的部分结果，才自然发送中间消息；中间消息之后可以继续工作。最终完成后用 telegram.sendFinal，再 runtime.endTask。简单聊天就自然回复，不要播报系统状态。禁止复读用户原话。`,
    ),
    ephemeralText('sub-banned', `## Banned substrings\n${bannedWords.join(', ')}`),
    ephemeralText('sub-journal', journal ? `## Recent diary snippet\n${journal}` : ''),
    ...(journalChannelLink
      ? [ephemeralText('journal-channel', buildJournalCapabilityNote(journalChannelLink, 'subagent'))]
      : []),
    volatileText('sub-now', `## Now\n${formatBeijingNowLine()}\nBegin.`),
  ];
}
