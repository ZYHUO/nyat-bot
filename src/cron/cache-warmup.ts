// ────────────────────────────────────────
// Prompt-cache warmup — 保持 CodeAct 回复模型的静态 system 前缀"热"着
// ────────────────────────────────────────
//
// 诊断:真实回复的 system 前缀已按 static tier 稳定,但流量稀疏(~28 条/小时),
// 4k-token 的前缀在 provider 缓存 TTL 内被挤掉 → 下次又 miss。
// 对策:每 CACHE_WARMUP_INTERVAL_MIN 分钟,拿**与真实 CodeAct 任务逐字节相同**的
// static system 前缀(executor 同一组装路径,不含 per-chat 动态段)发一个极小请求,
// 让前缀保持热。默认关(CACHE_WARMUP_ENABLED)。

import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { callWithFallback } from '../ai/fallback.js';
import { buildCodeActStablePrefix } from '../subagent/stable-prefix.js';

export async function runCacheWarmup(): Promise<void> {
  if (!env().CACHE_WARMUP_ENABLED) return;
  // 睡着时没有回复流量,预热无意义且白花钱 —— 和其它主动 cron 一样跳过(idle/proactive-scan 同款)。
  try {
    const { isAsleep } = await import('../tracking/sleep.js');
    if (await isAsleep()) return;
  } catch { /* non-critical */ }
  try {
    // 与真实 CodeAct 任务同一份 static 前缀(DeepSeek 自动缓存最长公共前缀 = 这段 system)。
    // usage 跟随 CODEACT_USAGE,否则预热打到另一条链,前缀缓存不会命中。
    const system = buildCodeActStablePrefix();
    await callWithFallback({
      usage: env().CODEACT_USAGE || 'reply',
      systemCachePrefix: system,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: 'ping(系统预热,忽略,只回 ok)' },
      ],
      maxTokens: 8,
      suppressMetrics: true, // 别把预热合成流量混进它本要观测的 reply 指标
    });
    logger.debug('cache warmup ping sent');
  } catch (err) {
    logger.debug({ err }, 'cache warmup failed (non-critical)');
  }
}
