/**
 * S03 failsafe 分型：任务失败不得「随便接一句」；纯聊天才允许自然短接。
 */
import { describe, expect, it } from 'vitest';
import {
  buildFailsafeSystemPrompt,
  buildFailsafeUserPrompt,
  classifyFailsafe,
  type FailsafeSignals,
} from '../../../src/subagent/failsafe-policy.js';

const base: FailsafeSignals = {
  hasContract: false,
  produced: false,
  producedFinal: false,
  timedOut: false,
  deliveryUnknown: false,
  closed: false,
  isSelfPlay: false,
  isGoalCheck: false,
  background: false,
  qqAssignment: false,
};

describe('classifyFailsafe', () => {
  it('纯聊天没回上 → chat_failsafe', () => {
    expect(classifyFailsafe(base)).toBe('chat_failsafe');
  });

  it('有合同 / 调过工具 / 超时 / 已有最终投递 → task_failsafe', () => {
    expect(classifyFailsafe({ ...base, hasContract: true })).toBe('task_failsafe');
    expect(classifyFailsafe({ ...base, produced: true })).toBe('task_failsafe');
    expect(classifyFailsafe({ ...base, producedFinal: true })).toBe('task_failsafe');
    expect(classifyFailsafe({ ...base, timedOut: true })).toBe('task_failsafe');
  });

  it('后台 / 自玩 / QQ assignment / 未知送达 / 已关闭 → silent', () => {
    expect(classifyFailsafe({ ...base, background: true })).toBe('silent');
    expect(classifyFailsafe({ ...base, isSelfPlay: true })).toBe('silent');
    expect(classifyFailsafe({ ...base, qqAssignment: true })).toBe('silent');
    expect(classifyFailsafe({ ...base, deliveryUnknown: true })).toBe('silent');
    expect(classifyFailsafe({ ...base, closed: true })).toBe('silent');
  });
});

describe('failsafe prompts', () => {
  it('chat-failsafe 保留自然短接，task-failsafe 禁止「随便接一句」', () => {
    const chatSystem = buildFailsafeSystemPrompt('identity', 'chat_failsafe');
    const taskSystem = buildFailsafeSystemPrompt('identity', 'task_failsafe');
    expect(chatSystem).toContain('诚实说明没搞定');
    expect(taskSystem).toContain('诚实说明任务没完成');
    expect(taskSystem).not.toContain('自然接一句');
    expect(taskSystem).toContain('不要随便接一句');

    const chatUser = buildFailsafeUserPrompt({ direction: 'd', context: 'c', mode: 'chat_failsafe' });
    const taskUser = buildFailsafeUserPrompt({ direction: 'd', context: 'c', mode: 'task_failsafe' });
    expect(chatUser).toContain('自然接一句');
    expect(taskUser).toContain('任务未完成');
    expect(taskUser).toContain('不要随便接一句');
  });
});
