import { z } from 'zod';
import 'dotenv/config';
import { AIConfigError } from './shared/errors.js';

// booleanFromEnv 已移到 ./env-sections/_shared.ts（12 个段文件共用一份）。

import { infraSection } from './env-sections/infra.js';
import { memorySection } from './env-sections/memory.js';
import { timingSection } from './env-sections/timing.js';
import { judgeSection } from './env-sections/judge.js';
import { cognitionSection } from './env-sections/cognition.js';
import { coreSection } from './env-sections/core.js';
import { aiSection } from './env-sections/ai.js';
import { selfSection } from './env-sections/self.js';
import { turnSection } from './env-sections/turn.js';
import { metaSection } from './env-sections/meta.js';
import { featuresSection } from './env-sections/features.js';
import { socialSection } from './env-sections/social.js';
import { lifeSection } from './env-sections/life.js';

const envSchema = z.object({
  ...infraSection,
  ...memorySection,
  ...timingSection,
  ...judgeSection,
  ...cognitionSection,
  ...aiSection,
  ...coreSection,
  ...selfSection,
  ...turnSection,
  ...metaSection,
  ...featuresSection,
  ...socialSection,
  ...lifeSection,
});


export type Env = z.infer<typeof envSchema>;

export function parseEnv(overrides?: Record<string, string | undefined>): Env {
  const source = overrides ?? process.env;
  return envSchema.parse(source);
}

let _env: Env | undefined;

export function env(): Env {
  if (!_env) {
    _env = parseEnv();
  }
  return _env;
}

// ── AI Provider & Usage parsing from env ──────────────────

export interface EnvProvider {
  name: string;
  endpoint: string;
  apiKey: string;
  model: string;
  apiFormat?: 'openai' | 'claude';
  stream?: boolean;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  disableThinking?: boolean;
  insecureTLS?: boolean;
  /** 强制走 raw fetch 路径(而非 Vercel AI SDK generateText):裸路径对畸形/空响应用
   *  安全可选链、返空不崩;某些端点(如 gemini)偶尔返回空 choices 会把 SDK 崩成
   *  "reading 'message'" → 无谓回退。AI_PROVIDER_X_RAW=true 开。 */
  forceRaw?: boolean;
  /** per-provider 每次尝试超时(ms)覆盖 usage 超时;给慢模型(如 mundo)单独放宽用。 */
  timeout?: number;
  /** per-provider maxTokens 覆盖;给推理模型(如 mundo)单独放宽,防被小 maxTokens 截断成空。 */
  maxTokens?: number;
  /** per-provider temperature 强制覆盖(调用方显式值也让位):给只接受固定温度的模型
   *  (如 kimi-k3 只允许 temperature=1,否则 400 invalid temperature)。
   *
   *  round 12（新 goal）：`'omit'` = 这个 provider **不要传 temperature 字段**。
   *  dshkimi 实测：传 1 同 prompt 6 次翻 1 次，不传 6/6 一致。
   *  见 AIImage.temperature / AILabel.temperature 的注释。 */
  temperature?: number | 'omit';
  /** 声明是否支持图片输入(P2 多模态回复)。undefined=未知(照发,provider 自己拒);
   *  false=明确不支持(带图调用直接跳过该 label,不白烧一跳)。 */
  vision?: boolean;
  /** 声明是否支持 `video_url` content part(2026-09-21 视频理解)。
   *  **必须显式 true 才进 video usage 的候选池**——"返回 200"不等于"看得懂":
   *  实测 step-3.7-flash 收下 video_url 但 content 为空(token 全烧 reasoning 上)。
   *  没声明的一律不当视频供应商用,宁可按手动链走 step5。 */
  video?: boolean;
  /** Smart Group auto-assign 质量分层: high=主力回复模型, medium=中等(judge/summarize),
   *  low=廉价快模型(gate/cheap batch)。未声明默认 medium。 */
  tier?: 'high' | 'medium' | 'low';
}

export interface EnvUsage {
  label: string;
  backups: string[];
  timeout?: number;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
}

let _providers: Map<string, EnvProvider> | undefined;
let _usages: Map<string, EnvUsage> | undefined;

const TRUE_STRINGS = new Set(['true', '1', 'yes', 'on']);
const FALSE_STRINGS = new Set(['false', '0', 'no', 'off']);

/** 与 env-sections/_shared.ts 的 booleanFromEnv 同一套布尔口径；非法值直接拒绝。 */
function readBool(value: string | undefined, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (TRUE_STRINGS.has(normalized)) return true;
  if (FALSE_STRINGS.has(normalized)) return false;
  throw new AIConfigError(`${key}: invalid boolean "${value}" (expected true/false/1/0/yes/no/on/off)`);
}

/** 严格正整数：拒绝 123abc、负数、0、小数与科学计数法。 */
function readPositiveInt(value: string | undefined, key: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new AIConfigError(`${key}: expected a positive integer, got "${value}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new AIConfigError(`${key}: expected a positive integer, got "${value}"`);
  }
  return parsed;
}

/** 严格非负有限数：拒绝 123abc、负值、Infinity/NaN。 */
function readNumber(value: string | undefined, key: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    throw new AIConfigError(`${key}: expected a finite number, got "${value}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new AIConfigError(`${key}: expected a non-negative finite number, got "${value}"`);
  }
  return parsed;
}

function readTemperature(value: string | undefined, key: string, allowOmit: true): number | 'omit' | undefined;
function readTemperature(value: string | undefined, key: string, allowOmit?: false): number | undefined;
function readTemperature(
  value: string | undefined,
  key: string,
  allowOmit = false,
): number | 'omit' | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.toLowerCase() === 'omit') {
    if (allowOmit) return 'omit';
    throw new AIConfigError(`${key}: "omit" is only valid for AI_PROVIDER_* temperature`);
  }
  return readNumber(trimmed, key);
}

const API_FORMATS = new Set(['openai', 'claude']);
function readApiFormat(value: string | undefined, key: string): 'openai' | 'claude' | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (!API_FORMATS.has(normalized)) {
    throw new AIConfigError(`${key}: invalid format "${value}" (expected openai|claude)`);
  }
  return normalized as 'openai' | 'claude';
}

const REASONING_LEVELS = new Set(['none', 'low', 'medium', 'high']);
function readReasoning(value: string | undefined, key: string): 'none' | 'low' | 'medium' | 'high' | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (!REASONING_LEVELS.has(normalized)) {
    throw new AIConfigError(`${key}: invalid reasoning "${value}" (expected none|low|medium|high)`);
  }
  return normalized as 'none' | 'low' | 'medium' | 'high';
}

const PROVIDER_TIERS = new Set(['high', 'medium', 'low']);
function readTier(value: string | undefined, key: string): 'high' | 'medium' | 'low' | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (!PROVIDER_TIERS.has(normalized)) {
    throw new AIConfigError(`${key}: invalid tier "${value}" (expected high|medium|low)`);
  }
  return normalized as 'high' | 'medium' | 'low';
}

function addProviderIfMissing(
  providers: Map<string, EnvProvider>,
  name: string,
  config: {
    endpoint?: string;
    apiKey?: string;
    model?: string;
    apiFormat?: 'openai' | 'claude';
    stream?: boolean;
  },
): void {
  if (providers.has(name) || !config.endpoint || !config.model) return;
  providers.set(name, {
    name,
    endpoint: config.endpoint,
    apiKey: config.apiKey ?? '',
    model: config.model,
    apiFormat: config.apiFormat,
    stream: config.stream,
  });
}

function buildLegacyProviders(source: NodeJS.ProcessEnv, providers: Map<string, EnvProvider>): void {
  const primaryEndpoint = source['AI_BASE_URL'];
  const primaryKey = source['AI_API_KEY'];

  addProviderIfMissing(providers, 'reply', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_REPLY'],
  });
  addProviderIfMissing(providers, 'vision', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_VISION'],
  });
  addProviderIfMissing(providers, 'judge', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_JUDGE'] ?? source['AI_MODEL_REPLY'],
  });
  addProviderIfMissing(providers, 'summarize', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_SUMMARIZE'] ?? source['AI_MODEL_REPLY'],
  });
  addProviderIfMissing(providers, 'allowlist_review', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_ALLOWLIST_REVIEW'] ?? source['AI_MODEL_REPLY'],
  });
  addProviderIfMissing(providers, 'path_reflection', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model:
      source['AI_MODEL_PATH_REFLECTION']
      ?? source['AI_MODEL_JUDGE']
      ?? source['AI_MODEL_REPLY'],
  });
  addProviderIfMissing(providers, 'reply_splitter', {
    endpoint: primaryEndpoint,
    apiKey: primaryKey,
    model: source['AI_MODEL_REPLY_SPLITTER'] ?? source['AI_MODEL_REPLY'],
  });

  const localEndpoint = source['LOCAL_AI_BASE_URL'];
  const localKey = source['LOCAL_AI_API_KEY'];
  addProviderIfMissing(providers, 'local_judge', {
    endpoint: localEndpoint,
    apiKey: localKey,
    model: source['LOCAL_AI_MODEL_JUDGE'],
  });
  addProviderIfMissing(providers, 'local_summarize', {
    endpoint: localEndpoint,
    apiKey: localKey,
    model: source['LOCAL_AI_MODEL_SUMMARIZE'],
  });
  addProviderIfMissing(providers, 'local_allowlist_review', {
    endpoint: localEndpoint,
    apiKey: localKey,
    model: source['LOCAL_AI_MODEL_ALLOWLIST'] ?? source['LOCAL_AI_MODEL_ALLOWLIST_REVIEW'],
  });
  addProviderIfMissing(providers, 'local_path_reflection', {
    endpoint: localEndpoint,
    apiKey: localKey,
    model: source['LOCAL_AI_MODEL_PATH_REFLECTION'] ?? source['LOCAL_AI_MODEL_JUDGE'],
  });
}

function addUsageIfMissing(
  usages: Map<string, EnvUsage>,
  name: string,
  config: EnvUsage | null,
): void {
  if (!config || usages.has(name)) return;
  usages.set(name, config);
}

function buildLegacyUsageRouting(source: NodeJS.ProcessEnv, usages: Map<string, EnvUsage>): void {
  const hasPrimary = !!(source['AI_BASE_URL'] && source['AI_MODEL_REPLY']);
  if (!hasPrimary) return;

  addUsageIfMissing(usages, 'reply', {
    label: 'reply',
    backups: [],
  });
  addUsageIfMissing(usages, 'vision', {
    label: source['AI_MODEL_VISION'] ? 'vision' : 'reply',
    backups: [],
  });
  addUsageIfMissing(usages, 'judge', {
    label: source['LOCAL_AI_MODEL_JUDGE'] ? 'local_judge' : 'judge',
    backups: source['LOCAL_AI_MODEL_JUDGE'] ? ['judge'] : (source['AI_MODEL_REPLY'] ? ['reply'] : []),
    timeout: 30_000,
    maxTokens: 200,
    temperature: 0,
  });
  addUsageIfMissing(usages, 'summarize', {
    label: source['LOCAL_AI_MODEL_SUMMARIZE'] ? 'local_summarize' : 'summarize',
    backups: source['LOCAL_AI_MODEL_SUMMARIZE'] ? ['summarize'] : (source['AI_MODEL_REPLY'] ? ['reply'] : []),
    timeout: 120_000,
  });
  addUsageIfMissing(usages, 'allowlist_review', {
    label: source['LOCAL_AI_MODEL_ALLOWLIST'] || source['LOCAL_AI_MODEL_ALLOWLIST_REVIEW']
      ? 'local_allowlist_review'
      : 'allowlist_review',
    backups:
      source['LOCAL_AI_MODEL_ALLOWLIST'] || source['LOCAL_AI_MODEL_ALLOWLIST_REVIEW']
        ? ['allowlist_review']
        : (source['AI_MODEL_REPLY'] ? ['reply'] : []),
    timeout: 60_000,
  });
  addUsageIfMissing(usages, 'path_reflection', {
    label: source['LOCAL_AI_MODEL_PATH_REFLECTION'] ? 'local_path_reflection' : 'path_reflection',
    backups:
      source['LOCAL_AI_MODEL_PATH_REFLECTION']
        ? ['path_reflection']
        : (source['AI_MODEL_JUDGE'] ? ['judge'] : (source['AI_MODEL_REPLY'] ? ['reply'] : [])),
    timeout: 20_000,
    maxTokens: 200,
    temperature: 0,
  });
  addUsageIfMissing(usages, 'reply_splitter', {
    label: source['AI_MODEL_REPLY_SPLITTER'] ? 'reply_splitter' : 'reply',
    backups: source['AI_MODEL_REPLY'] ? ['reply'] : [],
    timeout: 30_000,
    maxTokens: 500,
    temperature: 0,
  });
}

/**
 * Parse AI_PROVIDER_<NAME>_ENDPOINT/KEY/MODEL/FORMAT/STREAM from process.env.
 * Provider names are lowercased from the env key.
 * Also synthesizes legacy AI_BASE_URL / AI_MODEL_* routing so fresh setups and migrations keep working.
 */
export function getProviders(): Map<string, EnvProvider> {
  if (_providers) return _providers;

  const source = process.env;
  const groups = new Map<string, Record<string, string>>();

  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith('AI_PROVIDER_') || !value) continue;
    const rest = key.slice('AI_PROVIDER_'.length);
    const fields = ['ENDPOINT', 'KEY', 'MODEL', 'FORMAT', 'STREAM', 'REASONING', 'THINKING', 'INSECURE', 'TIMEOUT', 'MAX_TOKENS', 'TEMPERATURE', 'RAW', 'VISION', 'VIDEO', 'TIER'] as const;
    let matchedField: string | undefined;
    let providerName: string | undefined;
    for (const f of fields) {
      if (rest.endsWith(`_${f}`)) {
        matchedField = f;
        providerName = rest.slice(0, -(f.length + 1));
        break;
      }
    }
    if (!matchedField || !providerName) continue;
    const name = providerName.toLowerCase();
    if (!groups.has(name)) groups.set(name, {});
    groups.get(name)![matchedField] = value;
  }

  const providers = new Map<string, EnvProvider>();
  for (const [name, fields] of Array.from(groups.entries())) {
    if (!fields['ENDPOINT'] || !fields['MODEL']) continue;
    const prefix = `AI_PROVIDER_${name.toUpperCase()}`;
    providers.set(name, {
      name,
      endpoint: fields['ENDPOINT'],
      apiKey: fields['KEY'] ?? '',
      model: fields['MODEL'],
      apiFormat: readApiFormat(fields['FORMAT'], `${prefix}_FORMAT`),
      stream: readBool(fields['STREAM'], `${prefix}_STREAM`),
      reasoningEffort: readReasoning(fields['REASONING'], `${prefix}_REASONING`),
      disableThinking: fields['THINKING']?.trim().toLowerCase() === 'disabled',
      insecureTLS: readBool(fields['INSECURE'], `${prefix}_INSECURE`),
      forceRaw: readBool(fields['RAW'], `${prefix}_RAW`),
      timeout: readPositiveInt(fields['TIMEOUT'], `${prefix}_TIMEOUT`),
      maxTokens: readPositiveInt(fields['MAX_TOKENS'], `${prefix}_MAX_TOKENS`),
      // round 12（新 goal）：支持字面量 `omit` —— 这个 label 不要传 temperature 字段。
      // dshkimi 实测：传 1 → 同 prompt 6 次翻 1 次；不传 → 6/6 一致。
      // 详见 AILabel.temperature 的注释。
      temperature: readTemperature(fields['TEMPERATURE'], `${prefix}_TEMPERATURE`, true),
      vision: readBool(fields['VISION'], `${prefix}_VISION`),
      video: readBool(fields['VIDEO'], `${prefix}_VIDEO`),
      tier: readTier(fields['TIER'], `${prefix}_TIER`),
    });
  }

  buildLegacyProviders(source, providers);
  _providers = providers;
  return _providers;
}

/**
 * Parse AI_USAGE_<NAME>_LABEL/BACKUPS/TIMEOUT/MAX_TOKENS/TEMPERATURE/JSON_MODE from process.env.
 * Usage names are lowercased (with underscores preserved for multi-word names like REPLY_PRO).
 * Also synthesizes compatibility routing for legacy AI_MODEL_* envs when explicit AI_USAGE_* entries are absent.
 */
export function getUsageRouting(): Map<string, EnvUsage> {
  if (_usages) return _usages;

  const source = process.env;
  const groups = new Map<string, Record<string, string>>();

  for (const [key, value] of Object.entries(source)) {
    if (!key.startsWith('AI_USAGE_') || !value) continue;
    const rest = key.slice('AI_USAGE_'.length);
    const fields = ['LABEL', 'BACKUPS', 'TIMEOUT', 'MAX_TOKENS', 'TEMPERATURE', 'JSON_MODE'] as const;
    let matchedField: string | undefined;
    let usageName: string | undefined;
    for (const f of fields) {
      if (rest.endsWith(`_${f}`)) {
        matchedField = f;
        usageName = rest.slice(0, -(f.length + 1));
        break;
      }
    }
    if (!matchedField || !usageName) continue;
    const name = usageName.toLowerCase();
    if (!groups.has(name)) groups.set(name, {});
    groups.get(name)![matchedField] = value;
  }

  const usages = new Map<string, EnvUsage>();
  for (const [name, fields] of Array.from(groups.entries())) {
    if (!fields['LABEL']) continue;
    const prefix = `AI_USAGE_${name.toUpperCase()}`;
    usages.set(name, {
      label: fields['LABEL'].toLowerCase(),
      backups: fields['BACKUPS']
        ? fields['BACKUPS'].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [],
      timeout: readPositiveInt(fields['TIMEOUT'], `${prefix}_TIMEOUT`),
      maxTokens: readPositiveInt(fields['MAX_TOKENS'], `${prefix}_MAX_TOKENS`),
      temperature: readTemperature(fields['TEMPERATURE'], `${prefix}_TEMPERATURE`),
      jsonMode: fields['JSON_MODE'] !== undefined
        ? readBool(fields['JSON_MODE'], `${prefix}_JSON_MODE`)
        : undefined,
    });
  }

  buildLegacyUsageRouting(source, usages);
  _usages = usages;
  return _usages;
}

export function _resetEnvRoutingCache(): void {
  _providers = undefined;
  _usages = undefined;
}
