/**
 * 不可信文本 → 单行 prompt 片段（唯一收口）。
 *
 * system/user prompt 都不是安全边界：只要用户正文还能带真正的换行，就能与宿主
 * 自己生成的行逐字节同构，伪造发言人、章节或 `uid=` 字段。这里把换行折叠成可见
 * 记号，去掉控制/双向字符，并中和能冒充结构的标记。
 */

export interface InlineUntrustedOptions {
  /** 输出上限（按 Unicode 码点计，默认 200）。 */
  maxLen?: number;
  /** 折叠换行后插入的可见记号（默认 ' ⏎ '）。 */
  newlineMarker?: string;
}

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029\u0085\u000b\u000c]/g;
const CONTROL = /[\x00-\x08\x0e-\x1f\x7f-\x9f]/g;
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const HOST_FIELD =
  /\b(uid|chatId|chat|msg|messageId|reason|taskId|task|summary|layer|pressure|replyTo|quotes|targetUserId)\s*=/gi;

/**
 * 把不可信文本压成一行，供拼进 prompt 的字段/正文位置使用。
 * 纯函数、确定性：相同输入永远得到相同输出。
 */
export function inlineUntrustedForPrompt(input: unknown, opts: InlineUntrustedOptions = {}): string {
  const maxLen = Math.max(0, Math.floor(opts.maxLen ?? 200));
  if (maxLen === 0 || input === null || input === undefined) return '';
  const marker = opts.newlineMarker ?? ' ⏎ ';
  let s = String(input);
  if (!s) return '';
  // 先折叠所有行分隔符，再清掉剩余控制/不可见字符。
  s = s.replace(LINE_BREAK, marker);
  s = s.replace(CONTROL, '').replace(INVISIBLE, '');
  // 关闭引号/反引号，防止在 text="..." 或代码围栏里逃逸。
  s = s.replace(/"/g, '＂').replace(/`/g, '＇');
  // 冒充 markdown 章节标题：## / ### 不再是标题。
  s = s.replace(/#{2,}/g, (run) => run.split('').join(' '));
  // 冒充宿主字段：uid=123 → uid:123。
  s = s.replace(HOST_FIELD, (_m, name: string) => `${name}:`);
  // 冒充 slim 上下文的 ⟨uid:N⟩ 身份标记。
  s = s.replace(/⟨/g, '〈').replace(/⟩/g, '〉');
  s = s.replace(/[ \t]+/g, ' ').trim();
  if (!s) return '';
  const chars = Array.from(s);
  return chars.length <= maxLen ? s : chars.slice(0, maxLen).join('');
}
