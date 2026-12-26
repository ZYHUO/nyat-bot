import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/env.js', () => ({
  env: () => ({
    SANDBOX_BWRAP_ENABLED: false,
    SANDBOX_TERMINAL_ENABLED: false,
    SANDBOX_REQUIRE_ISOLATION: true,
    ONEBOT_MEDIA_ENABLED: false,
  }),
}));

import { buildCodeActStablePrefix } from '../../../src/subagent/stable-prefix.js';
import { assembleCodeActPromptParts, codeActMethodsForChat } from '../../../src/subagent/capability-prompt.js';
import { applySandboxAvailabilityNotes } from '../../../src/subagent/sandbox-prompt.js';
import { getSandboxCapability } from '../../../src/sandbox/terminal.js';
import { EXECUTOR_SYSTEM } from '../../../src/subagent/executor-system.js';

describe('CodeAct stable prefix (cache warmup source of truth)', () => {
  it('matches the exact static tier assembled by the real CodeAct path', () => {
    const methods = codeActMethodsForChat(-1);
    const expected = assembleCodeActPromptParts({
      base: applySandboxAvailabilityNotes(EXECUTOR_SYSTEM, getSandboxCapability()),
      methods,
      chatId: -1,
    }).stable;
    expect(buildCodeActStablePrefix()).toBe(expected);
  });

  it('is deterministic and contains the capability note, not per-chat context', () => {
    const first = buildCodeActStablePrefix();
    const second = buildCodeActStablePrefix();
    expect(first).toBe(second);
    expect(first).toContain('## 当前隔离执行能力');
    expect(first).toContain('telegram.sendText');
    expect(first).not.toContain('## 最近聊天');
    expect(first).not.toContain('## 本轮必须回的那一句');
  });

  it('changes when the executor system prompt changes (warmup cannot drift silently)', () => {
    const prefix = buildCodeActStablePrefix();
    expect(prefix.startsWith(EXECUTOR_SYSTEM.slice(0, 80))).toBe(true);
  });
});
