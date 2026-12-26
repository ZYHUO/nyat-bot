import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { probeLiveSkill } from '../../live/skill-examples-probe.js';

const testCase = { name: 'SYNTHETIC', url: 'https://example.invalid/value', check: (body: string) => body === 'ok' };

describe('explicit live skill probes', () => {
  it('fails on network errors instead of returning a pass', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
    await expect(probeLiveSkill(testCase, fetchImpl)).rejects.toThrow('live network request failed');
  });

  it.each([403, 429, 503])('fails on HTTP %i instead of silently skipping', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }));
    await expect(probeLiveSkill(testCase, fetchImpl)).rejects.toThrow(`live HTTP status ${status}`);
  });

  it('fails on a bad response shape', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('bad'));
    await expect(probeLiveSkill(testCase, fetchImpl)).rejects.toThrow('live response shape mismatch');
  });

  it('is excluded from the default suite and has an explicit runner', () => {
    expect(existsSync('tests/unit/pipeline/skill-examples-live.test.ts')).toBe(false);
    expect(readFileSync('vitest.config.ts', 'utf8')).toContain("include: ['tests/**/*.test.ts']");
    expect(readFileSync('tests/live/vitest.config.ts', 'utf8')).toContain("include: ['tests/live/**/*.live.ts']");
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(packageJson.scripts['test:live']).toContain('tests/live/vitest.config.ts');
  });
});
