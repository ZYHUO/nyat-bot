import { describe, it } from 'vitest';
import { LIVE_SKILL_CASES, probeLiveSkill } from './skill-examples-probe.js';

describe('example skills live probes (explicit opt-in; failures are failures)', () => {
  for (const testCase of LIVE_SKILL_CASES) {
    it(`${testCase.name} reaches ${new URL(testCase.url).host} with the expected shape`, async () => {
      await probeLiveSkill(testCase);
    }, 30_000);
  }
});
