import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const RETIRED_FILES = [
  'src/core/loop.ts',
  'src/core/state.ts',
  'src/core/prompt/system.ts',
  'src/core/blackboard/snapshot.ts',
  'src/core/promote.ts',
];

const RETIRED_EXPORTS = [
  'runCoreTick',
  'shadowCompare',
  'isCoreChat',
  'assembleState',
  'assembleSystemPrompt',
  'freezeBeliefSnapshot',
  'promoteProposal',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(?:ts|mts|js)$/.test(entry.name) ? [path] : [];
  });
}

describe('Core v2 loop retirement', () => {
  it('removes the callerless loop and its private dependency files', () => {
    for (const path of RETIRED_FILES) expect(existsSync(path), path).toBe(false);
  });

  it('has no remaining imports or references to retired exports', () => {
    const files = [...sourceFiles('src'), ...sourceFiles('scripts'), ...sourceFiles('tests')]
      .filter((path) => path !== 'tests/unit/core/retirement.test.ts');
    const references = files.flatMap((path) => {
      const text = readFileSync(path, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      return RETIRED_EXPORTS.filter((name) => new RegExp(`\\b${name}\\b`).test(text)).map((name) => `${path}: ${name}`);
    });
    expect(references).toEqual([]);
  });

  it('keeps the modules still referenced by production readers', () => {
    for (const path of [
      'src/core/migrate.ts',
      'src/core/beliefs/store.ts',
      'src/core/blackboard/store.ts',
      'src/core/l2/execute.ts',
      'src/core/permission/tiers.ts',
      'src/core/skills/lifecycle.ts',
      'src/core/drives/score.ts',
      'src/core/agenda/proposals.ts',
    ]) {
      expect(existsSync(path), path).toBe(true);
    }
    expect(readFileSync('src/cron/unified-tick.ts', 'utf8')).toContain("core/drives/score.js");
    expect(readFileSync('src/cron/unified-tick.ts', 'utf8')).toContain("core/agenda/proposals.js");
    expect(readFileSync('src/tracking/user-profile.ts', 'utf8')).toContain("core/migrate.js");
    expect(readFileSync('src/agent/cognitive-workspace.ts', 'utf8')).toContain("core/blackboard/store.js");
  });

  it('keeps deploy verification on live Core storage without pinning the retired loop', () => {
    const deploy = readFileSync('scripts/verify-deploy.mts', 'utf8');
    expect(deploy).toContain("['blackboard 总闸', 'blackboardEnabled']");
    for (const name of RETIRED_EXPORTS) expect(deploy).not.toContain(name);
  });
});
