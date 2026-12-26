/**
 * S03 task-deadline 纯逻辑测试：可注入时钟，锁死首条 ACK / 单轮 / 总预算。
 */
import { describe, expect, it } from 'vitest';
import { TaskDeadline } from '../../../src/subagent/task-deadline.js';

function clock(start = 1_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

describe('TaskDeadline', () => {
  it('关闭时所有预算返回 undefined / 无限，不会触发任何 deadline', () => {
    const c = clock();
    const d = new TaskDeadline({ enabled: false, firstAckMs: 10, turnMs: 20, totalMs: 30, now: c.now });
    c.advance(10_000);
    expect(d.isEnabled).toBe(false);
    expect(d.beginTurn()).toBeUndefined();
    expect(d.turnRemainingMs()).toBeUndefined();
    expect(d.totalExpired()).toBe(false);
    expect(d.totalRemainingMs()).toBe(Number.POSITIVE_INFINITY);
    expect(d.observeFirstAckDeadline()).toBe(false);
    expect(d.snapshot()).toMatchObject({ enabled: false, totalExpired: false, firstAckExceeded: false });
  });

  it('首条 ACK 超时只提醒一次；已确认后永不触发', () => {
    const c = clock();
    const d = new TaskDeadline({ enabled: true, firstAckMs: 100, turnMs: 200, totalMs: 1000, now: c.now });
    c.advance(50);
    expect(d.observeFirstAckDeadline()).toBe(false);
    c.advance(60);
    expect(d.observeFirstAckDeadline()).toBe(true);
    expect(d.observeFirstAckDeadline()).toBe(false); // 只一次

    const c2 = clock();
    const d2 = new TaskDeadline({ enabled: true, firstAckMs: 100, turnMs: 200, totalMs: 1000, now: c2.now });
    expect(d2.markAck()).toBe(true);
    expect(d2.markAck()).toBe(false);
    c2.advance(500);
    expect(d2.observeFirstAckDeadline()).toBe(false);
    expect(d2.snapshot().firstAckAt).toBe(1_000);
  });

  it('单轮预算受 turnMs 与剩余总预算双重封顶', () => {
    const c = clock();
    const d = new TaskDeadline({ enabled: true, firstAckMs: 100, turnMs: 200, totalMs: 300, now: c.now });
    expect(d.beginTurn()).toBe(200);
    c.advance(150);
    expect(d.turnRemainingMs()).toBe(50); // 同一轮内：turnMs 先封顶
    expect(d.totalRemainingMs()).toBe(150);
    c.advance(100); // 本轮 200ms 已用完，总预算还剩 50ms
    expect(d.turnRemainingMs()).toBe(0);
    expect(d.beginTurn()).toBe(50); // 新一轮：剩余总预算先封顶
    c.advance(60);
    expect(d.totalExpired()).toBe(true);
    expect(d.beginTurn()).toBe(0);
  });

  it('总 deadline 到点后可观测，snapshot 反映全部维度', () => {
    const c = clock();
    const d = new TaskDeadline({ enabled: true, firstAckMs: 100, turnMs: 500, totalMs: 400, now: c.now });
    d.beginTurn();
    c.advance(420);
    expect(d.totalExpired()).toBe(true);
    expect(d.snapshot()).toMatchObject({
      enabled: true,
      totalExpired: true,
      firstAckExceeded: true,
      totalRemainingMs: 0,
      turnRemainingMs: 0,
    });
  });
});
