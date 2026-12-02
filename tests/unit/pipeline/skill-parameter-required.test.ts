import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { skillEntry, skillSchema } from '../../../src/pipeline/tools/skill-loader.js';
import { pluginBundleSchema } from '../../../src/plugins/schema.js';

describe('skill parameter requiredness', () => {
  it('preserves and enforces required and optional shipped-skill parameters', () => {
    const skill = skillSchema.parse(JSON.parse(readFileSync('skills/CRYPTO_PRICE.json', 'utf8')));
    expect(skill.parameters.coin?.required).toBe(true);
    expect(skill.parameters.currencies?.required).toBe(false);
    const schema = skillEntry(skill).parameterSchema;
    expect(schema.safeParse({ coin: 'bitcoin' }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
  });

  it('preserves required marketplace parameters through bundle validation', () => {
    const bundle = pluginBundleSchema.parse(JSON.parse(readFileSync('marketplace/examples/skill-httpbin-echo.plugin.json', 'utf8')));
    expect(bundle.manifest.skills[0]?.parameters.text?.required).toBe(true);
  });

  it('rejects prototype-sensitive parameter names instead of silently dropping them', () => {
    const raw = JSON.parse('{"name":"UNSAFE","description":"unsafe","parameters":{"__proto__":{"type":"string","description":"bad"}},"execute":{"type":"http","url":"https://example.test","method":"GET"}}');
    expect(() => skillSchema.parse(raw)).toThrow();
  });
});
