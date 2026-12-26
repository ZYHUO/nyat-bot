// S03：failsafe 分类（chat-failsafe vs task-failsafe）。
//
// 旧实现只有一条兜底分支：不管任务是聊天还是干活，只要模型没产出，
// 就用同一句「如果是聊天没回上，随便接一句」去生成一条回复。
// 后果：一个已经调过工具、签了验收合同、或者超时的**任务**失败后，
// 模型被允许「随便接一句」——既可能假装完成，也可能把失败说成闲聊。
//
// 这里把决策做成纯函数，executor 只负责按结果生成 prompt 与终态摘要：
//   - chat_failsafe：纯聊天没回上（没合同、没调过工具、没超时）→ 允许自然短接。
//   - task_failsafe：有合同/调过工具/超时 → 只能诚实报告失败原因与已有进展。
//   - silent：后台/自玩/QQ assignment/未知送达/已关闭 → 不发送。

export type FailsafeMode = 'chat_failsafe' | 'task_failsafe' | 'silent';

export interface FailsafeSignals {
  hasContract: boolean;
  produced: boolean;
  producedFinal: boolean;
  timedOut: boolean;
  deliveryUnknown: boolean;
  closed: boolean;
  isSelfPlay: boolean;
  isGoalCheck: boolean;
  background: boolean;
  qqAssignment: boolean;
}

export function classifyFailsafe(signals: FailsafeSignals): FailsafeMode {
  if (signals.deliveryUnknown || signals.closed) return 'silent';
  if (signals.background || signals.isSelfPlay || signals.qqAssignment) return 'silent';
  if (signals.hasContract || signals.produced || signals.producedFinal || signals.timedOut) {
    return 'task_failsafe';
  }
  return 'chat_failsafe';
}

export function buildFailsafeSystemPrompt(
  identity: string,
  mode: Exclude<FailsafeMode, 'silent'>,
): string {
  const suffix = mode === 'chat_failsafe'
    ? '现在只输出一句纯文本回复，不要 JSON，不要代码。诚实说明没搞定，别假装完成了；如果只是聊天没回上，自然接一句即可。'
    : '现在只输出一段纯文本回复，不要 JSON，不要代码。诚实说明任务没完成的原因与已有进展，别假装完成了；不要随便接一句。';
  return `${identity}\n\n${suffix}`;
}

export function buildFailsafeUserPrompt(input: {
  direction: string;
  context: string;
  mode: Exclude<FailsafeMode, 'silent'>;
}): string {
  const body = input.mode === 'chat_failsafe'
    ? '诚实说明情况。如果只是聊天没回上，自然接一句。'
    : '任务未完成。只说明失败原因和已完成的进展，不要随便接一句，不要假装完成。';
  return `direction: ${input.direction}\ncontext:\n${input.context}\n\n${body}`;
}
