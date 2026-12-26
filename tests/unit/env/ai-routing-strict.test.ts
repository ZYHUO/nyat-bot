import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Importing src/env.ts must never load a developer or deployment .env.
vi.mock('dotenv/config', () => ({}));

import { AIConfigError } from '../../../src/shared/errors.js';
import { _resetEnvRoutingCache, getProviders, getUsageRouting } from '../../../src/env.js';

const AI_ENV_RE = /^(AI_|LOCAL_AI_|CLAUDE_|REPLY_BACKUP|MUNDO_)/;

function clearAiEnv(): void {
  for (const name of Object.keys(process.env)) {
    if (AI_ENV_RE.test(name)) vi.stubEnv(name, undefined);
  }
  _resetEnvRoutingCache();
}

function setProvider(name: string, fields: Record<string, string>): void {
  for (const [field, value] of Object.entries(fields)) {
    vi.stubEnv(`AI_PROVIDER_${name.toUpperCase()}_${field}`, value);
  }
}

function setUsage(name: string, fields: Record<string, string>): void {
  for (const [field, value] of Object.entries(fields)) {
    vi.stubEnv(`AI_USAGE_${name.toUpperCase()}_${field}`, value);
  }
}

beforeEach(() => {
  clearAiEnv();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetEnvRoutingCache();
});

describe('AI provider strict parsing', () => {
  it('parses every provider field with strict types', () => {
    setProvider('alpha', {
      ENDPOINT: 'https://alpha.invalid/v1',
      KEY: 'synthetic-key',
      MODEL: 'alpha-model',
      FORMAT: 'claude',
      STREAM: 'yes',
      REASONING: 'medium',
      THINKING: 'disabled',
      INSECURE: 'on',
      RAW: '1',
      TIMEOUT: '45000',
      MAX_TOKENS: '8192',
      TEMPERATURE: 'omit',
      VISION: 'true',
      VIDEO: 'off',
      TIER: 'high',
    });

    const provider = getProviders().get('alpha');
    expect(provider).toEqual({
      name: 'alpha',
      endpoint: 'https://alpha.invalid/v1',
      apiKey: 'synthetic-key',
      model: 'alpha-model',
      apiFormat: 'claude',
      stream: true,
      reasoningEffort: 'medium',
      disableThinking: true,
      insecureTLS: true,
      forceRaw: true,
      timeout: 45000,
      maxTokens: 8192,
      temperature: 'omit',
      vision: true,
      video: false,
      tier: 'high',
    });
  });

  it('accepts openai format, zero temperature, and falsey boolean spellings', () => {
    setProvider('beta', {
      ENDPOINT: 'https://beta.invalid/v1',
      MODEL: 'beta-model',
      FORMAT: 'openai',
      STREAM: 'no',
      REASONING: 'none',
      TEMPERATURE: '0',
      TIER: 'low',
    });

    const provider = getProviders().get('beta');
    expect(provider?.apiFormat).toBe('openai');
    expect(provider?.stream).toBe(false);
    expect(provider?.reasoningEffort).toBe('none');
    expect(provider?.temperature).toBe(0);
    expect(provider?.tier).toBe('low');
  });

  it.each([
    ['TIMEOUT', '123abc'],
    ['TIMEOUT', '0'],
    ['TIMEOUT', '-5'],
    ['TIMEOUT', '1.5'],
    ['TIMEOUT', '1e3'],
    ['MAX_TOKENS', '123abc'],
    ['MAX_TOKENS', '0'],
    ['MAX_TOKENS', '-1'],
    ['FORMAT', 'bogus'],
    ['REASONING', 'bogus'],
    ['TIER', 'bogus'],
    ['STREAM', 'maybe'],
    ['VISION', 'maybe'],
    ['TEMPERATURE', '-1'],
    ['TEMPERATURE', '1.5.5'],
  ])('rejects invalid provider %s=%s with AIConfigError', (field, value) => {
    setProvider('gamma', {
      ENDPOINT: 'https://gamma.invalid/v1',
      MODEL: 'gamma-model',
      [field]: value,
    });

    expect(() => getProviders()).toThrow(AIConfigError);
    // A failed parse must not cache a partial provider map.
    expect(() => getProviders()).toThrow(AIConfigError);
  });

  it('does not cache a partial map after a failure', () => {
    setProvider('bad', { ENDPOINT: 'https://bad.invalid/v1', MODEL: 'bad', FORMAT: 'bogus' });
    expect(() => getProviders()).toThrow(AIConfigError);

    clearAiEnv();
    setProvider('good', { ENDPOINT: 'https://good.invalid/v1', MODEL: 'good' });
    expect(getProviders().get('good')?.model).toBe('good');
  });

  it('keeps legacy AI_BASE_URL / AI_MODEL_* synthesis working', () => {
    vi.stubEnv('AI_BASE_URL', 'https://legacy.invalid/v1');
    vi.stubEnv('AI_API_KEY', 'synthetic-legacy-key');
    vi.stubEnv('AI_MODEL_REPLY', 'legacy-reply');
    vi.stubEnv('AI_MODEL_JUDGE', 'legacy-judge');

    const providers = getProviders();
    expect(providers.get('reply')).toMatchObject({
      endpoint: 'https://legacy.invalid/v1',
      model: 'legacy-reply',
    });
    expect(providers.get('judge')?.model).toBe('legacy-judge');
  });
});

describe('AI usage routing strict parsing', () => {
  it('parses valid usage routing fields strictly', () => {
    setUsage('alpha', {
      LABEL: 'AlphaLabel',
      BACKUPS: ' one, TWO ,, ',
      TIMEOUT: '30000',
      MAX_TOKENS: '2000',
      TEMPERATURE: '0',
      JSON_MODE: 'on',
    });

    expect(getUsageRouting().get('alpha')).toEqual({
      label: 'alphalabel',
      backups: ['one', 'two'],
      timeout: 30000,
      maxTokens: 2000,
      temperature: 0,
      jsonMode: true,
    });
  });

  it('accepts JSON_MODE=off and rejects invalid booleans', () => {
    setUsage('alpha', { LABEL: 'alpha', JSON_MODE: 'off' });
    expect(getUsageRouting().get('alpha')?.jsonMode).toBe(false);

    clearAiEnv();
    setUsage('alpha', { LABEL: 'alpha', JSON_MODE: 'maybe' });
    expect(() => getUsageRouting()).toThrow(AIConfigError);
  });

  it.each([
    ['TIMEOUT', '123abc'],
    ['TIMEOUT', '0'],
    ['TIMEOUT', '-100'],
    ['TIMEOUT', '1.5'],
    ['MAX_TOKENS', '123abc'],
    ['MAX_TOKENS', '0'],
    ['TEMPERATURE', '-1'],
    ['TEMPERATURE', 'omit'],
  ])('rejects invalid usage %s=%s with AIConfigError', (field, value) => {
    setUsage('alpha', { LABEL: 'alpha', [field]: value });
    expect(() => getUsageRouting()).toThrow(AIConfigError);
  });

  it('keeps legacy usage synthesis working', () => {
    vi.stubEnv('AI_BASE_URL', 'https://legacy.invalid/v1');
    vi.stubEnv('AI_MODEL_REPLY', 'legacy-reply');

    const usage = getUsageRouting();
    expect(usage.get('reply')).toMatchObject({ label: 'reply', backups: [] });
    expect(usage.get('judge')).toMatchObject({ label: 'judge', timeout: 30000, maxTokens: 200, temperature: 0 });
  });
});
