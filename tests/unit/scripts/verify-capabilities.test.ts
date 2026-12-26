import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPABILITY_SUITES, findRedisServer, verifyCapabilityReport } from '../../../scripts/verify-capabilities.mts';

const report = () => ({ success: true, numFailedTests: 0, numFailedTestSuites: 0, numPendingTests: 0,
  numPassedTests: CAPABILITY_SUITES.length,
  testResults: CAPABILITY_SUITES.map(name => ({ name: resolve(name), status: 'passed', assertionResults: [{ status: 'passed' }] })) });

describe('required capability verification', () => {
  it('requires every capability suite and rejects skipped assertions', () => {
    expect(verifyCapabilityReport(report())).toBe(CAPABILITY_SUITES.length);
    for (const change of [
      (value: ReturnType<typeof report>) => { value.numPendingTests = 1; },
      (value: ReturnType<typeof report>) => { value.testResults[0]!.assertionResults[0]!.status = 'skipped'; },
      (value: ReturnType<typeof report>) => { value.testResults.pop(); },
    ]) {
      const candidate = report(); change(candidate);
      expect(() => verifyCapabilityReport(candidate)).toThrow();
    }
  });

  it('finds Redis only through an absolute executable path', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'nyat-capability-path-'));
    try {
      const executable = join(temporary, 'redis-server');
      writeFileSync(executable, '#!/bin/sh\n'); chmodSync(executable, 0o755);
      expect(findRedisServer({ NYATBOT_TEST_REDIS_SERVER: executable, PATH: '' })).toBe(executable);
      expect(findRedisServer({ NYATBOT_TEST_REDIS_SERVER: 'redis-server', PATH: temporary })).toBeUndefined();
      expect(findRedisServer({ PATH: temporary })).toBe(executable);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
