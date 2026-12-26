import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Resolve Python for census subprocesses, with UTF-8 output on legacy hosts. */
export function testPythonEnv(): NodeJS.ProcessEnv {
  const configured = process.env.NYATBOT_TEST_PYTHON;
  const candidates = [configured, '/opt/nyatbot-python/bin/python3', 'python3'].filter((value): value is string => !!value);
  const python = candidates.find(candidate => candidate.includes('/') ? existsSync(candidate) : true) ?? 'python3';
  return { ...process.env, NYATBOT_TEST_PYTHON: python, PYTHONIOENCODING: 'utf-8' };
}
