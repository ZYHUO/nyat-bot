/** Required Redis/bwrap capability checks; every assertion must run. */
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Redis and bwrap are required by the production runtime. The NyatDB native
// addon is optional (the TypeScript engine is the supported fallback), so its
// suite stays opt-in through NYATBOT_REQUIRE_NATIVE_TEST instead of making the
// standard verification impossible on hosts without a Rust toolchain.
export const CAPABILITY_SUITES = [
  'tests/unit/ai/workload-redis.test.ts',
  'tests/unit/agent/checkpoint-retirement-redis.test.ts',
  'tests/unit/pipeline/context/mid-term-redis.test.ts',
  'tests/unit/sandbox/terminal-bwrap.test.ts',
] as const;

export function findRedisServer(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = source['NYATBOT_TEST_REDIS_SERVER'];
  if (configured) {
    if (!isAbsolute(configured)) return undefined;
    try { accessSync(configured, constants.X_OK); return configured; } catch { return undefined; }
  }
  for (const directory of (source['PATH'] ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, 'redis-server');
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* keep searching */ }
  }
  // The deployed service keeps Redis outside the login shell's PATH.
  const deployed = '/opt/nyatbot-redis/bin/redis-server';
  try { accessSync(deployed, constants.X_OK); return deployed; } catch { return undefined; }
}

export function verifyCapabilityReport(report: unknown): number {
  const value = report as { success?: unknown; numFailedTests?: number; numFailedTestSuites?: number;
    numPendingTests?: number; numTodoTests?: number; numPassedTests?: number;
    testResults?: Array<{ name: string; status: string; assertionResults?: Array<{ status: string }> }> };
  if (!value || value.success !== true || value.numFailedTests !== 0 || value.numFailedTestSuites !== 0
    || value.numPendingTests !== 0 || (value.numTodoTests ?? 0) !== 0
    || !Number.isSafeInteger(value.numPassedTests) || value.numPassedTests! < 1
    || !Array.isArray(value.testResults) || value.testResults.length !== CAPABILITY_SUITES.length) {
    throw new Error('capability_checks_incomplete');
  }
  const found = new Set<string>();
  for (const result of value.testResults) {
    const normalized = result.name.replaceAll('\\', '/');
    const suite = CAPABILITY_SUITES.find(name => normalized.endsWith('/' + name));
    if (!suite || found.has(suite) || result.status !== 'passed' || !result.assertionResults?.length
      || result.assertionResults.some(test => test.status !== 'passed')) throw new Error('capability_suite_not_passed');
    found.add(suite);
  }
  if (value.testResults.reduce((total, suite) => total + suite.assertionResults!.length, 0) !== value.numPassedTests) {
    throw new Error('capability_pass_count_mismatch');
  }
  return value.numPassedTests!;
}

export function runCapabilities(): Record<string, unknown> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const redisServer = findRedisServer();
  if (!redisServer) throw new Error('redis_server_unavailable');
  const temporary = mkdtempSync(join(tmpdir(), 'nyatbot-capability-verification-'));
  const cleanup = (): void => {
    if (dirname(temporary) !== tmpdir() || !temporary.startsWith(join(tmpdir(), 'nyatbot-capability-verification-'))) {
      throw new Error('unsafe_fixture_cleanup');
    }
    rmSync(temporary, { recursive: true, force: true });
  };
  try {
    const emptyEnv = join(temporary, 'empty.env');
    writeFileSync(emptyEnv, '', { mode: 0o600 });
    const childEnv: NodeJS.ProcessEnv = {};
    for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      if (process.env[name] !== undefined) childEnv[name] = process.env[name];
    }
    Object.assign(childEnv, {
      NODE_ENV: 'test', LOG_LEVEL: 'fatal', LOG_LEVEL_DYNAMIC: 'false', NO_COLOR: '1',
      BOT_TOKEN: '0000000000:TEST_TOKEN_FOR_VITEST_ONLY', BOT_USERNAME: 'fixture_bot',
      REDIS_URL: 'redis://127.0.0.1:1', SQLITE_PATH: join(temporary, 'fixture.db'),
      DOTENV_CONFIG_PATH: emptyEnv,
      NYATBOT_REQUIRE_REDIS_TEST: '1', NYATBOT_REQUIRE_BWRAP_TEST: '1',
      NYATBOT_TEST_REDIS_SERVER: redisServer,
    });
    const resultPath = join(temporary, 'tests.json');
    const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...CAPABILITY_SUITES,
      '--pool=forks', '--maxWorkers=2', '--reporter=json', '--outputFile=' + resultPath],
    { cwd: root, env: childEnv, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (result.error || result.status !== 0) {
      try {
        const failed = JSON.parse(readFileSync(resultPath, 'utf8')) as { testResults: Array<{ name: string; status: string }> };
        console.error(JSON.stringify({ failedSuites: failed.testResults.filter(item => item.status !== 'passed')
          .map(item => CAPABILITY_SUITES.find(name => item.name.replaceAll('\\', '/').endsWith('/' + name)) ?? 'unknown') }));
      } catch { /* No raw process stderr: it is not an acceptance report. */ }
      throw new Error('capability_verification_failed');
    }
    const passed = verifyCapabilityReport(JSON.parse(readFileSync(resultPath, 'utf8')));
    return { success: true, mode: 'capabilities', suites: CAPABILITY_SUITES.length, passed, skipped: 0,
      redisServer, nativeAddonRequired: false, bwrapRuntimeRequired: true };
  } finally {
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    console.error('Usage: node --import tsx scripts/verify-capabilities.mts');
    process.exitCode = 64;
  } else {
    try { console.log(JSON.stringify(runCapabilities())); }
    catch (error) {
      const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'capability_verification_failed';
      console.log(JSON.stringify({ success: false, mode: 'capabilities', code })); process.exitCode = 1;
    }
  }
}
