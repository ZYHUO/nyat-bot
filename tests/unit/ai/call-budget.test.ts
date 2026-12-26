import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallBudget } from '../../../src/ai/call-budget.js';

afterEach(() => { vi.useRealTimers(); });

describe('CallBudget', () => {
  it('未启用时既不设 deadline 也不限制 attempt', () => {
    const budget = new CallBudget({ deadlineMs: 0, maxAttempts: 0 });
    expect(budget.signal).toBeUndefined();
    expect(budget.remainingMs()).toBe(Number.POSITIVE_INFINITY);
    expect(budget.deadlineExceeded).toBe(false);
    expect(budget.consumeAttempt()).toBe(true);
    expect(budget.consumeAttempt()).toBe(true);
    expect(budget.canAttempt()).toBe(true);
    budget.dispose();
  });

  it('attempt 上限用尽后 consumeAttempt 返回 false 且不继续消耗', () => {
    const budget = new CallBudget({ deadlineMs: 0, maxAttempts: 2 });
    expect(budget.consumeAttempt()).toBe(true);
    expect(budget.consumeAttempt()).toBe(true);
    expect(budget.attemptsExhausted).toBe(true);
    expect(budget.consumeAttempt()).toBe(false);
    expect(budget.attemptsUsed).toBe(2);
    budget.dispose();
  });

  it('deadline 到点后 signal abort、remainingMs 归零且不能再发起 attempt', () => {
    vi.useFakeTimers();
    const budget = new CallBudget({ deadlineMs: 100, maxAttempts: 3 });
    expect(budget.signal).toBeDefined();
    expect(budget.remainingMs()).toBe(100);
    vi.advanceTimersByTime(99);
    expect(budget.deadlineExceeded).toBe(false);
    expect(budget.signal!.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(budget.deadlineExceeded).toBe(true);
    expect(budget.signal!.aborted).toBe(true);
    expect(budget.remainingMs()).toBe(0);
    expect(budget.canAttempt()).toBe(false);
    expect(budget.consumeAttempt()).toBe(false);
    budget.dispose();
  });

  it('dispose 后不再触发 deadline abort（不泄漏定时器）', () => {
    vi.useFakeTimers();
    const budget = new CallBudget({ deadlineMs: 50, maxAttempts: 0 });
    budget.dispose();
    vi.advanceTimersByTime(100);
    expect(budget.signal!.aborted).toBe(false);
  });

  it('时钟注入可以确定性判断过期', () => {
    let now = 1000;
    const budget = new CallBudget({ deadlineMs: 50, maxAttempts: 0, now: () => now });
    expect(budget.remainingMs()).toBe(50);
    now = 1040;
    expect(budget.deadlineExceeded).toBe(false);
    now = 1050;
    expect(budget.deadlineExceeded).toBe(true);
    expect(budget.remainingMs()).toBe(0);
    budget.dispose();
  });
});
