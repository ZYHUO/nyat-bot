import { describe, expect, it } from 'vitest';
import {
  activeAffectIntensity,
  affectRegulation,
  defaultAffectExpiresAt,
  renderAffectExpressionHint,
} from '../../../src/agent/affect.js';
import { affectEpisodeSchema, type AffectEpisode } from '../../../src/agent/nyatos-contracts.js';

const scope = { visibility: 'chat' as const, chatId: 42 };
const startedAt = 1_700_000_000;
function episode(overrides: Partial<AffectEpisode> = {}): AffectEpisode {
  return {
    schema: 'affect_episode.v1',
    id: 'affect-1',
    scope,
    kind: 'disappointment',
    secondaryKind: 'hurt',
    intensity: 0.8,
    valence: -0.4,
    arousal: 0.5,
    startedAt,
    updatedAt: startedAt,
    expiresAt: defaultAffectExpiresAt('disappointment', startedAt, 0.8),
    status: 'active',
    triggerEventIds: [],
    state: '以为对方会上心，结果被敷衍了，有点委屈但还想靠近',
    expressionState: '语气轻一点，不装没事，也不连环追问',
    ...overrides,
  };
}

describe('complex affect expression', () => {
  it('accepts nuanced kinds, secondary feelings, state and expiry', () => {
    expect(affectEpisodeSchema.safeParse(episode()).success).toBe(true);
    expect(affectEpisodeSchema.safeParse(episode({ kind: 'guilt', secondaryKind: 'shame' })).success).toBe(true);
    expect(affectEpisodeSchema.safeParse(episode({ kind: 'anxiety', secondaryKind: 'curiosity' })).success).toBe(true);
  });

  it('bounds expiry and decays active intensity instead of keeping it forever', () => {
    const value = episode();
    const expiresAt = defaultAffectExpiresAt(value.kind, value.startedAt, value.intensity);
    expect(expiresAt).toBeGreaterThanOrEqual(value.startedAt + 30 * 60);
    expect(expiresAt).toBeLessThanOrEqual(value.startedAt + 48 * 3600);
    expect(activeAffectIntensity(value, value.startedAt)).toBeCloseTo(0.8, 5);
    expect(activeAffectIntensity(value, value.startedAt + 3600)).toBeLessThan(0.8);
    expect(activeAffectIntensity(value, expiresAt)).toBe(0);
  });

  it('renders the stored inner state and a proportionate regulation hint', () => {
    const hint = renderAffectExpressionHint(episode(), startedAt + 60);
    expect(hint).toContain('失望');
    expect(hint).toContain('被刺到');
    expect(hint).toContain('以为对方会上心');
    expect(hint).toContain('语气轻一点，不装没事，也不连环追问');
    expect(hint).toContain('不必复述这段记录');
    const regulated = renderAffectExpressionHint(episode({ expressionState: undefined }), startedAt + 60);
    expect(regulated).toContain('别把一次落空说成对方一贯如此');
  });

  it('does not turn negative feelings into aggression or indefinite grudges', () => {
    expect(affectRegulation('hurt')).toContain('不把受伤变成攻击');
    expect(affectRegulation('disappointment')).toContain('对事不对人');
    expect(affectRegulation('anxiety')).toContain('说具体担心');
    expect(affectRegulation('guilt')).toContain('承认和调整');
    expect(affectRegulation('envy')).toContain('不贬低对方');
    expect(renderAffectExpressionHint(episode({ status: 'resolved' }), startedAt + 60)).toBeNull();
  });
});
