// ────────────────────────────────────────
// 发送前文本结构检查（纯函数，无状态）
// ────────────────────────────────────────
// 从 host-api.ts 抽出，供发送路径与离线语料评估器共用同一实现。
// 这里只做确定性文本形状判断，不读 env / Redis / 网络。

// 2026-09-04 协议泄漏事故：goal 19 检查任务里模型把
//   早安主人～…
//   runtime.endTask("no_update")
//   endTask("no_update")
// 整段当纯文本发出（从未进 ```js 代码块）。出站前剥掉这类"把 API 调用当正文"的行：
// 其余部分是自然语言 → 只剥调用行照发；整段几乎都是调用语法 → 拒发/拒回。
// 模块级 export：executor 的 failsafe_plain_reply 路径也复用（那里不经过 host sendText）。
const API_CALL_LINE =
  /^(?:await\s+)?(?:runtime|telegram|memory|stickers|web|meta|computer|chats|goals|members|allowlist|admin|art|pixiv|linuxsb|self|console)\.\w+\s*\([\s\S]*?\)\s*;?$|^(?:await\s+)?endTask\s*\([\s\S]*?\)\s*;?$/;

export function stripApiCallLines(text: string): { clean: string; stripped: number } {
  if (!text.includes('(')) return { clean: text, stripped: 0 };
  const lines = text.split('\n');
  const kept: string[] = [];
  let stripped = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t && API_CALL_LINE.test(t)) {
      stripped += 1;
      continue;
    }
    kept.push(line);
  }
  return { clean: kept.join('\n').replace(/\n{3,}/g, '\n\n').trim(), stripped };
}

// Tool-result placeholders: what host tools return when a call cannot be served
// (bad argument, disabled feature, empty result). They are scaffolding for the
// MODEL to read, never text to send — observed 2026-09-18: the bot passed
// "(invalid chatId)" straight into the master's DM after calling
// chats.recentMessages with a bad id and echoing the result.
//
// Kept as one list rather than a loose regex so a new placeholder is a
// deliberate addition, and the guard stays exact instead of over-matching
// legitimate messages that merely contain parentheses.
const TOOL_PLACEHOLDERS: readonly string[] = [
  '(invalid chatId)',
  '(invalid uid)',
  '(context unavailable)',
  '(memory unavailable)',
  '(digest persist disabled)',
  '(empty query)',
  '(empty topic)',
  '(empty)',
  '(no hits)',
  '(pixiv disabled)',
  '(web search disabled)',
  '(linux.sb disabled)',
  '(那个群最近没有记录)',
  '(没有找到相关记录)',
  '(检索失败)',
  '(读取失败)',
  '(谈资库读取失败)',
];

/**
 * 工具**调用**语法的泄漏形态。
 *
 * 2026-09-20 生产事故：bot 把
 *   <web.search><args><query>…</query></args></web.search>
 * 原样发进了群。上面的 TOOL_PLACEHOLDERS 全是**结果**占位符（(invalid chatId) 等），
 * 兜底正则也只认 `(invalid …)` / `(… unavailable)`——调用语法整类漏掉。
 *
 * 而且它当时在日志里不可见：sendText 的 preview 只截 60 字符，调用标签在后面
 * 就被截掉了。所以守卫没触发 + 日志没痕迹 = 一个完全静默的泄漏类。
 *
 * 匹配要保守：要求「开标签 + 同名闭标签」且标签名形状像工具名（小写/点/数字），
 * 或者出现 `<args>`。避免把正常聊天里的 HTML 引用误杀。
 */
// 标签名必须含点：本系统所有工具名都是 `xxx.yyy`（web.search / chats.find /
// admin.mute / meta.request，见 logs 的 "host <tool>" 行）。要求点号后，
// `<b>粗体</b>` 这类合法 HTML 不会再被误杀。
const TOOL_CALL_TAG = /<([a-z][a-z0-9_]*\.[a-z0-9_.]+)\b[^>]*>[\s\S]*?<\/\1>/;

/** First tool-result placeholder found in `text`, or null. */
export function findToolPlaceholder(text: string): string | null {
  for (const ph of TOOL_PLACEHOLDERS) {
    if (text.includes(ph)) return ph;
  }
  // 工具**调用**语法（上面那类事故）。返回一个稳定标签便于日志定位。
  const call = TOOL_CALL_TAG.exec(text);
  // 必须返回**真实匹配串**：调用方用 `clean.split(leak).join('')` 按字面剥离，
  // 返回合成标签会让嵌入句子里的调用原样留在文本里（等于没修）。
  if (call) return call[0];
  if (text.includes('<args>')) return '<args>';
  if (text.includes('</args>')) return '</args>';
  // A bare parenthesised `invalid …` / `… unavailable` is the same class even if
  // a new tool invents one we have not listed yet.
  const generic = text.match(/\((?:invalid [^()]{1,40}|[^()]{1,40} unavailable|no [a-z ]{1,30} found)\)/i);
  return generic ? generic[0] : null;
}

// ────────────────────────────────────────
// 内部记账格式泄漏 — "（已回复 #3193）"
// ────────────────────────────────────────
//
// 2026-09-19 05:22 生产事故：Group 里 bot 先正常回了「2698 换块屏…」，
// 紧接着又发了一条 `（已回复 #3193）`。这不是工具占位符——全仓源码里根本没有
// 这个字符串。真正的来源是模型自己：`runtime.endTask(summary)` 的记录格式
// 在 session_digests 里有 1104 条，全部长成「已回复 @谁 #id，做了什么」。
// 模型把这条**写给自己看的记账摘要**当成了用户消息发了出去。
//
// 所以这属于第三类泄漏：不是工具脚手架，是"内部状态记账"滑进了用户通道。
// 只拦"整条就是一个状态记账"的极窄形态——带 `#id` 的状态词 + 无其它内容，
// 这样「已读不回是吧」这类正常吐槽不会误伤。
const STATUS_ACK_HEADS = '(已回复|已答复|已读|已发送|已收到|已转达|已送到|已处理|已看)';
/** 整条消息 ∈ {（已回复 #3193）/ 已回复 3193 / (已回复 #3193) } */
const STATUS_ACK_RE = new RegExp(
  `^[（(]?\\s*${STATUS_ACK_HEADS}\\s*#?\\s*\\d{1,12}\\s*[)）,，]?\\s*$`,
);

/** 整条是否只是一个"我已处理 #id"式内部记账；是则返回匹配串，否则 null。 */
export function findInternalStatusAck(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 40) return null;
  return STATUS_ACK_RE.test(t) ? t : null;
}
