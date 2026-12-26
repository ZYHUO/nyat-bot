import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  chats: [] as number[],
  ids: new Map<number, string[]>(),
  deleteMemories: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../src/memory/chroma.js', () => ({ deleteMemories: f.deleteMemories }));
vi.mock('../../../src/memory/importance.js', () => ({
  chatsWithMemory: () => f.chats,
  getForgettableIds: (chatId: number) => f.ids.get(chatId) ?? [],
}));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { child: () => f.log } }));

const { runMemoryDream } = await import('../../../src/cron/memory-dream.js');

function ids(chatId: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${chatId}_${index + 1}`);
}

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  vi.clearAllMocks();
  f.chats = [];
  f.ids.clear();
  f.deleteMemories.mockImplementation(async (chunk: string[]) => chunk.length);
});

describe('memory dream bounded scheduling', () => {
  it('yields between chunks and chats so timers stay responsive during a large run', async () => {
    f.chats = [-1, -2];
    f.ids.set(-1, ids(-1, 500));
    f.ids.set(-2, ids(-2, 500));
    f.deleteMemories.mockImplementation(async (chunk: string[]) => {
      const until = Date.now() + 2;
      while (Date.now() < until) { /* simulate a bounded synchronous SQLite chunk */ }
      return chunk.length;
    });
    let timerTicks = 0;
    const timer = setInterval(() => { timerTicks++; }, 5);
    try {
      await expect(runMemoryDream({ chunkSize: 25 })).resolves.toBe(1000);
    } finally {
      clearInterval(timer);
    }
    expect(timerTicks).toBeGreaterThanOrEqual(3);
    expect(f.deleteMemories).toHaveBeenCalledTimes(40);
  });

  it('caps each chat at its wall-clock deadline and continues with the next chat', async () => {
    let clock = 0;
    f.chats = [-1, -2];
    f.ids.set(-1, ids(-1, 200));
    f.ids.set(-2, ids(-2, 200));
    const total = await runMemoryDream({
      chunkSize: 50,
      chatBudgetMs: 25,
      runBudgetMs: 1_000,
      now: () => clock,
      yieldToEventLoop: async () => { clock += 10; },
    });
    expect(total).toBe(300);
    expect(f.deleteMemories).toHaveBeenCalledTimes(6);
    expect(f.log.info).toHaveBeenCalledWith(expect.objectContaining({ reason: 'completed', chatsCapped: 2 }), 'Memory dream: ended');
  });

  it('stops cleanly at the per-run deadline without starting later chats', async () => {
    let clock = 0;
    f.chats = [-1, -2];
    f.ids.set(-1, ids(-1, 500));
    f.ids.set(-2, ids(-2, 500));
    const total = await runMemoryDream({
      chunkSize: 50,
      chatBudgetMs: 1_000,
      runBudgetMs: 25,
      now: () => clock,
      yieldToEventLoop: async () => { clock += 10; },
    });
    expect(total).toBe(150);
    expect(f.deleteMemories).toHaveBeenCalledTimes(3);
    expect(f.deleteMemories.mock.calls.every(([chunk]) => String(chunk[0]).startsWith('-1_'))).toBe(true);
    expect(f.log.info).toHaveBeenCalledWith(expect.objectContaining({ reason: 'deadline', chatsProcessed: 1 }), 'Memory dream: ended');
  });

  it('isolates a failed downstream chunk and still processes subsequent chats', async () => {
    f.chats = [-1, -2];
    f.ids.set(-1, ids(-1, 100));
    f.ids.set(-2, ids(-2, 100));
    f.deleteMemories.mockImplementation(async (chunk: string[]) => String(chunk[0]).startsWith('-1_') ? 0 : chunk.length);
    await expect(runMemoryDream({ chunkSize: 50 })).resolves.toBe(100);
    expect(f.deleteMemories).toHaveBeenCalledTimes(3);
    expect(f.log.info).toHaveBeenCalledWith(expect.objectContaining({ chatsFailed: 1, chunksFailed: 1 }), 'Memory dream: ended');
  });

  it('bounds a hung downstream call by the per-chat timeout and continues', async () => {
    vi.useFakeTimers();
    f.chats = [-1, -2];
    f.ids.set(-1, ids(-1, 100));
    f.ids.set(-2, ids(-2, 100));
    f.deleteMemories.mockImplementation(async (chunk: string[], options: { timeoutMs?: number }) => {
      if (String(chunk[0]).startsWith('-1_')) {
        await new Promise(resolve => setTimeout(resolve, options.timeoutMs));
        return 0;
      }
      return chunk.length;
    });
    const running = runMemoryDream({ chunkSize: 50, chatBudgetMs: 20, runBudgetMs: 1_000 });
    await vi.runAllTimersAsync();
    await expect(running).resolves.toBe(100);
    expect(f.deleteMemories).toHaveBeenCalledTimes(3);
    expect(f.log.info).toHaveBeenCalledWith(expect.objectContaining({ chatsFailed: 1, chatsCapped: 1 }), 'Memory dream: ended');
  });

  it('honors an already-aborted scheduler signal without deleting anything', async () => {
    f.chats = [-1];
    f.ids.set(-1, ids(-1, 100));
    const controller = new AbortController();
    controller.abort(new Error('shutdown'));
    await expect(runMemoryDream({ signal: controller.signal })).resolves.toBe(0);
    expect(f.deleteMemories).not.toHaveBeenCalled();
    expect(f.log.info).toHaveBeenCalledWith(expect.objectContaining({ reason: 'aborted' }), 'Memory dream: ended');
  });
});
