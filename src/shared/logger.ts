import pino from 'pino';

const REDACTED = '[REDACTED]';

/**
 * 日志默认不落盘的字段名（归一化：小写、去掉 `_` 和 `-`）。
 *
 * 2026-09 审计（03_PRUNING_AND_UPGRADE_PLAN §3.4）：默认日志里出现过
 * 正文 preview、模型原始输出、最多 400 字的 textTail、工具结果尾部。
 * 隐私文本不该靠"每个调用点都记得别写"来保证——这里做兜底 redaction。
 * 需要看截断片段时，调用点用 `diagPreview` / `diagPriorPreview` /
 * `diagFullText` 这些显式诊断键（由 flag 控制，默认 OFF）。
 */
const REDACTED_KEYS = new Set([
  'text',
  'raw',
  'content',
  'body',
  'messages',
  'prompt',
  'completion',
  'response',
  'textcontent',
  'texttail',
  'rawsnippet',
  'tooloutput',
  'toolresult',
  'reply',
  'answer',
  'output',
  'apikey',
  'authorization',
  'auth',
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'cookie',
  'cookies',
  'setcookie',
  'headers',
]);

/** 显式诊断键：默认由 env flag 决定是否写入，redaction 不覆盖它们。 */
const DIAGNOSTIC_KEYS = new Set(['diagpreview', 'diagpriorpreview', 'diagfulltext']);

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /x-api-key["'\s:=]+[A-Za-z0-9._-]{12,}/gi,
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/** 把字符串里疑似密钥/令牌的片段替换掉，正常中文与标点保持原样。 */
export function redactSecrets(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

function redactError(err: Error, seen: WeakSet<object>, depth: number): Error {
  const clone = new Error(redactSecrets(err.message));
  clone.name = err.name;
  if (typeof err.stack === 'string') clone.stack = redactSecrets(err.stack);
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(err as unknown as Record<string, unknown>)) {
    if (key === 'message' || key === 'stack' || key === 'name') continue;
    extra[key] = redactValue(value, seen, depth + 1);
  }
  Object.assign(clone, extra);
  return clone;
}

function redactValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSecrets(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;

  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (value instanceof Uint8Array) return `[Uint8Array ${value.length} bytes]`;

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    if (depth > 6) return '[Object]';
    seen.add(value);
    try {
      if (value instanceof Error) return redactError(value, seen, depth);
      if (Array.isArray(value)) {
        return value.map((item) => redactValue(item, seen, depth + 1));
      }
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const normalized = normalizeKey(key);
        if (DIAGNOSTIC_KEYS.has(normalized)) {
          out[key] = typeof item === 'string' ? redactSecrets(item) : redactValue(item, seen, depth + 1);
        } else if (REDACTED_KEYS.has(normalized)) {
          out[key] = REDACTED;
        } else {
          out[key] = redactValue(item, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }

  return value;
}

/** pino `formatters.log`：默认把正文/密钥类字段替换为 `[REDACTED]`。 */
export function redactLogObject(object: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactValue(object, new WeakSet<object>(), 0);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}

export interface CreateLoggerOptions {
  level?: string;
  destination?: pino.DestinationStream;
  pretty?: boolean;
}

/** 构造 logger；测试可传内存 destination 验证真实序列化结果。 */
export function createLogger(options: CreateLoggerOptions = {}): pino.Logger {
  const level = options.level ?? process.env['LOG_LEVEL'] ?? 'info';
  const pretty = options.pretty ?? process.env['NODE_ENV'] !== 'production';
  const pinoOptions: pino.LoggerOptions = {
    level,
    formatters: { log: redactLogObject },
    ...(pretty && !options.destination
      ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
      : {}),
  };
  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export const logger = createLogger();

/**
 * round 85：**不重启就能开 debug。**
 *
 * 全仓 408 处 `logger.debug`，而生产 `LOG_LEVEL=info`——它们一律不可见。
 * 这个会话为这件事付过两次学费：
 *
 *   · round 75：截断重试走 debug，我 grep 到 0 条就判定"没走到"，
 *     排了十二项代码逻辑。真相是**走了但被过滤了**。
 *   · round 81：grep `AI call failed` 漏了 `Label failed, trying next`，
 *     把 570 次失败看成了 0 次。
 *
 * 原先唯一的办法是改 `.env` + restart。而限流/熔断是**瞬态**的——
 * 重启那 30 秒里要抓的东西早没了（round 87 还实测过重启后前 5 分钟
 * 是全天最差的窗口，全是旧熔断键）。
 *
 * 现在：`redis-cli set xxb:log:level debug EX 3600`（或调用
 * `setDynamicLogLevel('debug', 3600)`）就够，下一次 poll（30s）内生效，
 * TTL 到点自动收回。用 Redis 而不是信号/SIGHUP：跨机器一致、可 TTL、
 * 不用杀进程。
 */
export const LOG_LEVEL_KEY = 'xxb:log:level';
export const LEVEL_POLL_MS = 30_000;
export const LEVEL_TTL_FALLBACK_SEC = 3600;
export const VALID_LEVELS: ReadonlySet<string> = new Set([
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]);
const DISABLED_VALUES = new Set(['false', '0', 'no', 'off']);

export interface DynamicLogLevelRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode?: string, ttl?: number): Promise<unknown>;
  del?(key: string): Promise<unknown>;
}

export interface DynamicLogLevelDeps {
  redis?: DynamicLogLevelRedis;
  pollMs?: number;
  baseline?: string;
  pollImmediately?: boolean;
}

export interface DynamicLogLevelHandle {
  stop(): void;
  poll(): Promise<void>;
}

function normalizeBaseline(value: string | undefined): string {
  const normalized = (value ?? '').trim().toLowerCase();
  return VALID_LEVELS.has(normalized) ? normalized : 'info';
}

function dynamicLogLevelDisabled(): boolean {
  const raw = (process.env['LOG_LEVEL_DYNAMIC'] ?? '').trim().toLowerCase();
  return DISABLED_VALUES.has(raw);
}

/**
 * 纯函数：给定 Redis 里的原始值、baseline 和当前级别，算出下一个级别。
 * 空值 → 回到 baseline；合法值 → 该值；非法值 → 保持不变。
 */
export function resolveDynamicLevel(
  raw: string | null | undefined,
  baseline: string,
  current: string,
): string {
  const next = (raw ?? '').trim().toLowerCase();
  if (next === '') return baseline;
  if (VALID_LEVELS.has(next)) return next;
  return current;
}

function applyDynamicLevel(raw: string | null, baseline: string): void {
  // 修：必须先保存旧级别，再改 logger.level——否则日志里的 from 永远是改后的值。
  const from = logger.level;
  const target = resolveDynamicLevel(raw, baseline, from);
  if (target !== from) {
    logger.level = target;
    logger.warn(
      { from, to: target, via: 'redis ' + LOG_LEVEL_KEY },
      'log level changed (dynamic)',
    );
  }
}

export function startDynamicLogLevel(
  deps: DynamicLogLevelDeps = {},
): DynamicLogLevelHandle | null {
  if (dynamicLogLevelDisabled()) return null;
  const baseline = normalizeBaseline(deps.baseline ?? process.env['LOG_LEVEL']);
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const poll = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      let redis = deps.redis;
      if (!redis) {
        const { getRedis } = await import('../db/redis.js');
        redis = getRedis() as unknown as DynamicLogLevelRedis;
      }
      const raw = await redis.get(LOG_LEVEL_KEY);
      if (!stopped) applyDynamicLevel(raw, baseline);
    } catch {
      /* Redis 抖动不该影响日志 */
    } finally {
      inFlight = false;
    }
  };

  if (deps.pollImmediately !== false) void poll();
  const pollMs = deps.pollMs ?? LEVEL_POLL_MS;
  if (pollMs > 0) {
    timer = setInterval(() => {
      void poll();
    }, pollMs);
    timer.unref?.();
  }

  return {
    stop(): void {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    poll,
  };
}

/**
 * 运维封装：写入 Redis 并立刻生效，TTL 到点自动回到 baseline。
 * 等价于 `redis-cli set xxb:log:level debug EX 3600`，但会校验 level 与 TTL。
 */
export async function setDynamicLogLevel(
  level: string,
  ttlSec: number = LEVEL_TTL_FALLBACK_SEC,
  deps: { redis?: DynamicLogLevelRedis } = {},
): Promise<void> {
  const normalized = level.trim().toLowerCase();
  if (!VALID_LEVELS.has(normalized)) {
    throw new Error(`invalid log level: ${level}`);
  }
  if (!Number.isInteger(ttlSec) || ttlSec <= 0) {
    throw new Error(`invalid log level ttl: ${ttlSec}`);
  }
  let redis = deps.redis;
  if (!redis) {
    const { getRedis } = await import('../db/redis.js');
    redis = getRedis() as unknown as DynamicLogLevelRedis;
  }
  await redis.set(LOG_LEVEL_KEY, normalized, 'EX', ttlSec);
  applyDynamicLevel(normalized, normalizeBaseline(process.env['LOG_LEVEL']));
}

/** 清除动态级别并立刻回到 baseline。 */
export async function clearDynamicLogLevel(
  deps: { redis?: DynamicLogLevelRedis } = {},
): Promise<void> {
  let redis = deps.redis;
  if (!redis) {
    const { getRedis } = await import('../db/redis.js');
    redis = getRedis() as unknown as DynamicLogLevelRedis;
  }
  if (!redis.del) throw new Error('redis del unavailable');
  await redis.del(LOG_LEVEL_KEY);
  applyDynamicLevel(null, normalizeBaseline(process.env['LOG_LEVEL']));
}
