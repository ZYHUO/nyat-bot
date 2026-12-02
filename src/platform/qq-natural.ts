/** Host-side intent grammar; only a fresh authenticated owner message can commit. */
export function isQqSlashCommand(text: string): boolean {
  return /^\s*[/／]\s*[\p{L}\p{N}_]/u.test(text);
}

type Assignment = { target: string; mode: 'once' | 'participate'; text?: string; durationSeconds?: number; maxMessages?: number };
export type QqAssignmentIntent = { kind: 'assign'; input: Assignment }
  | { kind: 'status' | 'stop'; id: string } | { kind: 'help' };

const PREFIX = /^(?:(?:确认|请你|请|帮我|麻烦你|麻烦)\s*[，,]?\s*)?(?:到|去)\s*(?:QQ\s*群\s*)?/iu;
const TARGET = '(?:「([^」\\r\\n]{1,200})」|“([^”\\r\\n]{1,200})”|([^：:\\r\\n「」“”]{1,200}?))';
const ONCE = new RegExp(`^${TARGET}\\s*(?:里|内)?\\s*(?:说(?:一声|一句话?|一条消息)?|发(?:一条(?:消息)?|一句话?)|回(?:复)?(?:一句话?|一条(?:消息)?)|接一句)(?:\\s*[：:]\\s*([^\\r\\n]+)|[。！!]?\\s*)$`, 'u');
const PARTICIPATE = new RegExp(`^${TARGET}\\s*(?:里|内)?\\s*(?:参与|聊)\\s*(\\d{1,4})\\s*(秒|分钟)\\s*[，,]\\s*最多\\s*(?:回|发)\\s*(\\d{1,2})\\s*(?:条|句)(?:\\s*[：:]\\s*([^\\r\\n]+)|[。！!]?\\s*)$`, 'u');

export function parseQqAssignmentIntent(raw: string): QqAssignmentIntent | null {
  const text = raw.trim();
  const control = /^(?:帮我|请)?\s*(查询|查看|查一下|停止|取消)\s*(?:跨群)?(?:指派|发言任务)\s*(?:编号\s*)?([A-Za-z0-9_-]{1,128})[。！!？?]?$/u.exec(text);
  if (control) return { kind: /停止|取消/.test(control[1]!) ? 'stop' : 'status', id: control[2]! };
  if (/^(?:怎么|如何)(?:在别的群|跨群)(?:发言|说话|回复)[？?。]?$/u.test(text)) return { kind: 'help' };
  const m = PREFIX.exec(text);
  if (!m) return null;
  const body = text.slice(m[0].length);
  const once = ONCE.exec(body);
  if (once) return { kind: 'assign', input: { target: (once[1] ?? once[2] ?? once[3]!).trim(), mode: 'once',
    ...(once[4]?.trim() ? { text: once[4].trim() } : {}) } };
  const bounded = PARTICIPATE.exec(body);
  if (bounded) return { kind: 'assign', input: { target: (bounded[1] ?? bounded[2] ?? bounded[3]!).trim(), mode: 'participate',
    durationSeconds: Number(bounded[4]) * (bounded[5] === '分钟' ? 60 : 1), maxMessages: Number(bounded[6]),
    ...(bounded[7]?.trim() ? { text: bounded[7].trim() } : {}) } };
  return null;
}

export function formatQqAssignmentConfirmation(groupId: string, input: Assignment): string {
  const action = input.mode === 'once' ? '发一条消息' : `参与 ${input.durationSeconds} 秒，最多回 ${input.maxMessages} 条`;
  return `确认到 QQ 群 ${groupId} ${action}${input.text ? `：${input.text}` : ''}`;
}

export function parseQqRequestIntent(raw: string): { command: string; args: string } | null {
  const text = raw.trim().replace(/[？?。！!]$/, '').trim();
  if (/^(?:怎么|如何)(?:处理|审核)\s*QQ\s*申请$/iu.test(text)) return { command: 'qq帮助', args: '' };
  if (/^(?:帮我\s*|请\s*)?(?:查看|查一下|看一下|看看|列出)\s*(?:所有\s*)?(?:待审核的?\s*)?(?:QQ\s*)?申请$/iu.test(text)) return { command: 'qq申请', args: '' };
  if (/^(?:帮我\s*|请\s*)?(?:查看|查一下|看一下|看看)\s*(?:QQ\s*)?申请(?:的)?(?:历史|记录|处理记录)$/iu.test(text)) return { command: 'qq申请', args: '历史' };
  const decision = /^(?:帮我\s*|请\s*|确认\s*)?(通过|同意|批准|拒绝)\s*(?:这条\s*)?(?:QQ\s*)?(?:(?:好友|入群|加群)\s*)?申请\s*(?:编号\s*)?([a-f0-9-]{36})(?:\s*[：:]\s*([\s\S]{1,200}))?$/iu.exec(text);
  if (!decision) return null;
  return { command: decision[1] === '拒绝' ? 'qq拒绝' : 'qq通过', args: decision[2]! + (decision[3] ? ` ${decision[3]}` : '') };
}
