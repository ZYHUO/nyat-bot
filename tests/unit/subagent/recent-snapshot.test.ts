/**
 * recent-snapshot.test.ts — S04 request-scoped recent 快照。
 *
 * 锁死四件事：
 *  ① 同一 (chatId, threadId) 只读一次；较小 count 从更宽的缓存 slice(-count)。
 *  ② 更大 count 会重读并替换缓存；之后较小请求命中新缓存。
 *  ③ 并发请求合并到同一个 in-flight promise，不重复打底层。
 *  ④ loader 失败不缓存（下次重试），peek 在读前为 null。
 */
import { describe, expect, it, vi } from 'vitest';
import type { FormattedMessage } from '../../../src/shared/types.js';
import { createRecentSnapshot } from '../../../src/subagent/recent-snapshot.js';

function msg(id: number): FormattedMessage {
  return {
    messageId: id,
    role: 'user',
    uid: id,
    username: `u${id}`,
    fullName: `U${id}`,
    timestamp: id,
    textContent: `t${id}`,
    isForwarded: false,
  };
}

function range(from: number, to: number): FormattedMessage[] {
  const out: FormattedMessage[] = [];
  for (let i = from; i <= to; i += 1) out.push(msg(i));
  return out;
}

describe('createRecentSnapshot', () => {
  it('同一请求只读一次，较小 count 直接 slice(-count)', async () => {
    const loader = vi.fn(async () => range(1, 80));
    const snap = createRecentSnapshot(loader, 'test');

    const first = await snap.getRecent(-100, 80);
    const second = await snap.getRecent(-100, 20);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith(-100, 80, undefined);
    expect(first.map((m) => m.messageId)).toEqual(range(1, 80).map((m) => m.messageId));
    expect(second.map((m) => m.messageId)).toEqual(range(61, 80).map((m) => m.messageId));
    expect(snap.stats()).toEqual({ reads: 1, hits: 1 });
  });

  it('更大 count 重读并替换缓存，之后小 count 命中新缓存', async () => {
    const loader = vi.fn(async (_chatId: number, count: number) => range(1, count));
    const snap = createRecentSnapshot(loader, 'test');

    await snap.getRecent(-100, 80);
    const wider = await snap.getRecent(-100, 120);
    expect(loader.mock.calls.map((c) => c[1])).toEqual([80, 120]);
    expect(wider).toHaveLength(120);

    const narrow = await snap.getRecent(-100, 80);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(narrow.map((m) => m.messageId)).toEqual(range(41, 120).map((m) => m.messageId));
    expect(snap.stats()).toEqual({ reads: 2, hits: 1 });
  });

  it('并发请求合并为一次底层读取', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const loader = vi.fn(async () => {
      await gate;
      return range(1, 80);
    });
    const snap = createRecentSnapshot(loader, 'test');

    const p1 = snap.getRecent(-100, 80);
    const p2 = snap.getRecent(-100, 40);
    await Promise.resolve();
    release?.();
    const [a, b] = await Promise.all([p1, p2]);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(80);
    expect(b).toHaveLength(40);
  });

  it('loader 失败不缓存，下次调用重试成功', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce(range(1, 10));
    const snap = createRecentSnapshot(loader, 'test');

    await expect(snap.getRecent(-100, 80)).rejects.toThrow('redis down');
    expect(snap.peek(-100, 80)).toBeNull();
    const ok = await snap.getRecent(-100, 80);
    expect(ok).toHaveLength(10);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(snap.stats()).toEqual({ reads: 2, hits: 0 });
  });

  it('按 chatId 与 threadId 隔离缓存', async () => {
    const loader = vi.fn(async (chatId: number) => [msg(chatId)]);
    const snap = createRecentSnapshot(loader, 'test');

    const a = await snap.getRecent(-100, 80);
    const b = await snap.getRecent(-200, 80);
    const c = await snap.getRecent(-100, 80, 7);
    const d = await snap.getRecent(-100, 80);

    expect(loader).toHaveBeenCalledTimes(3);
    expect(a[0]!.messageId).toBe(-100);
    expect(b[0]!.messageId).toBe(-200);
    expect(c[0]!.messageId).toBe(-100);
    expect(d[0]!.messageId).toBe(-100);
    expect(snap.stats().hits).toBe(1);
  });

  it('无效 count 直接返回空数组且不触发 loader', async () => {
    const loader = vi.fn(async () => range(1, 10));
    const snap = createRecentSnapshot(loader, 'test');
    expect(await snap.getRecent(-100, 0)).toEqual([]);
    expect(await snap.getRecent(-100, -5)).toEqual([]);
    expect(snap.peek(-100, 0)).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });
});
