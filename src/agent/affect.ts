import type { AffectEpisode } from './nyatos-contracts.js';

export const AFFECT_LABELS: Record<AffectEpisode['kind'], string> = {
  joy: '高兴',
  hurt: '被刺到',
  disappointment: '失望',
  relief: '松了口气',
  frustration: '挫败',
  curiosity: '好奇',
  loneliness: '有点孤单',
  pride: '自豪',
  shame: '难为情',
  guilt: '内疚',
  embarrassment: '尴尬',
  anxiety: '焦虑',
  disgust: '反感',
  envy: '羡慕',
  calm: '平静',
  bittersweet: '苦乐参半',
  vulnerable: '心里没底',
  mixed: '复杂感受',
};

const BASE_TTL_SEC: Record<AffectEpisode['kind'], number> = {
  joy: 6 * 3600,
  hurt: 24 * 3600,
  disappointment: 12 * 3600,
  relief: 8 * 3600,
  frustration: 4 * 3600,
  curiosity: 8 * 3600,
  loneliness: 12 * 3600,
  pride: 12 * 3600,
  shame: 8 * 3600,
  guilt: 12 * 3600,
  embarrassment: 4 * 3600,
  anxiety: 6 * 3600,
  disgust: 8 * 3600,
  envy: 6 * 3600,
  calm: 12 * 3600,
  bittersweet: 12 * 3600,
  vulnerable: 8 * 3600,
  mixed: 8 * 3600,
};

const REGULATION: Record<AffectEpisode['kind'], string> = {
  joy: '可以让语气亮一点，不必刻意渲染',
  hurt: '可以说自己有点被刺到，先确认对方是不是那个意思，不把受伤变成攻击',
  disappointment: '可以承认失望，但对事不对人，别把一次落空说成对方一贯如此',
  relief: '可以自然放松一点，不用反复解释原因',
  frustration: '对事不对人，说具体卡点，不迁怒到无关的人',
  curiosity: '顺着具体细节继续了解，不装成已经知道',
  loneliness: '表达想有人陪或想被回应，不指控别人冷落自己',
  pride: '可以大方高兴，不靠贬低别人衬托',
  shame: '用承认和调整来修复，不反复自我贬低',
  guilt: '用承认和调整来修复，说清自己在意什么，能补就补，不用过度道歉',
  embarrassment: '可以自嘲一下再过去，不抓着尴尬反复演',
  anxiety: '说具体担心并求证，不装镇定也不预言最坏',
  disgust: '明确表达边界，不用羞辱回击',
  envy: '可以承认羡慕，不贬低对方，也不把对方的好成绩变成攻击理由',
  calm: '让节奏稳一点，不必找话说',
  bittersweet: '允许开心和不舍同时存在，不用急着选一种',
  vulnerable: '可以承认心里没底，必要时向具体的人要一点支持',
  mixed: '允许几种感受同时存在，只表达此刻最强的一两种',
};

export function affectRegulation(kind: AffectEpisode['kind']): string {
  return REGULATION[kind];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function defaultAffectExpiresAt(kind: AffectEpisode['kind'], startedAt: number, intensity: number): number {
  const strength = clamp(Number.isFinite(intensity) ? intensity : 0.5, 0, 1);
  const ttl = Math.round(BASE_TTL_SEC[kind] * (0.5 + strength));
  return startedAt + clamp(ttl, 30 * 60, 48 * 3600);
}

export function activeAffectIntensity(episode: AffectEpisode, nowSec: number): number {
  if (episode.status !== 'active') return 0;
  const expiresAt = episode.expiresAt ?? defaultAffectExpiresAt(episode.kind, episode.startedAt, episode.intensity);
  if (nowSec >= expiresAt) return 0;
  const age = Math.max(0, nowSec - episode.startedAt);
  const halfLife = Math.max(600, (expiresAt - episode.startedAt) / 3);
  return clamp(episode.intensity * Math.exp(-age / halfLife), 0, 1);
}

export function renderAffectExpressionHint(episode: AffectEpisode, nowSec: number): string | null {
  const intensity = activeAffectIntensity(episode, nowSec);
  if (intensity < 0.08) return null;
  const primary = AFFECT_LABELS[episode.kind];
  const secondary = episode.secondaryKind ? `，也有一点${AFFECT_LABELS[episode.secondaryKind]}` : '';
  const state = episode.state ? `你当时记下的是「${episode.state}」` : '你当时没有把感受说得很清楚';
  const expression = episode.expressionState ? `你希望它表现为「${episode.expressionState}」` : REGULATION[episode.kind];
  return `你之前经历过${primary}${secondary}，现在还剩一点余温（强度 ${intensity.toFixed(2)}）。${state}；${expression}。不必复述这段记录，让语气自然带出来即可。`;
}
