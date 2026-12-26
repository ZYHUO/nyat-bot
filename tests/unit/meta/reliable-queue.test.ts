import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  lists: new Map<string, string[]>(),
  hashes: new Map<string, Record<string, string>>(),
}));

vi.mock('../../../src/env.js', () => ({ env: () => ({ META_ATTENTION_TOP_N: 20, META_L0_COALESCE_MS: 0,
  META_DIRECT_COALESCE_MS: 0, META_PENDING_INTENT_ENABLED: false }) }));
vi.mock('../../../src/platform/onebot-notices.js', () => ({ isOneBotMessageRecalled: () => false }));
vi.mock('../../../src/meta/answered.js', () => ({ isMessageAnswered: async () => false,
  batchMessagesAnswered: async () => new Set<string>() }));
vi.mock('../../../src/shared/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../src/db/redis.js', () => ({ getRedis: () => ({
  multi: () => {
    const ops: Array<() => void> = [];
    const pipe = {
      rpush(key: string, value: string) { ops.push(() => { const a = store.lists.get(key) ?? []; a.push(value); store.lists.set(key, a); }); return pipe; },
      ltrim(key: string, start: number, stop: number) { ops.push(() => { const a = store.lists.get(key) ?? []; store.lists.set(key, a.slice(start, stop + 1)); }); return pipe; },
      exec: async () => { for (const op of ops) op(); return []; },
    };
    return pipe;
  },
  lrange: async (key: string, start: number, stop: number) => {
    const a = store.lists.get(key) ?? [];
    return stop < 0 ? a.slice(start) : a.slice(start, stop + 1);
  },
  del: async (key: string) => { store.lists.delete(key); store.hashes.delete(key); return 1; },
  hgetall: async (key: string) => store.hashes.get(key) ?? {},
  hdel: async (key: string, ...ids: string[]) => {
    const hash = store.hashes.get(key) ?? {};
    for (const id of ids) delete hash[id];
    store.hashes.set(key, hash);
    return 1;
  },
  eval: async (_script: string, _keys: number, key: string, processing: string) => {
    const a = store.lists.get(key) ?? [];
    store.lists.delete(key);
    if (a.length) {
      const hash = store.hashes.get(processing) ?? {};
      for (const raw of a) {
        const value = JSON.parse(raw) as { id?: string };
        hash[value.id ?? raw] = raw;
      }
      store.hashes.set(processing, hash);
    }
    return a;
  },
}) }));

import { AttentionAccumulator } from '../../../src/meta/attention.js';
import { GlobalState } from '../../../src/meta/global-state.js';

const item = (id: string) => ({ id, chatId: -100, layer: 'L0' as const, reason: 'test',
  messageId: 1, pressure: 100, createdAt: Date.now(), textPreview: id });

beforeEach(() => { store.lists.clear(); store.hashes.clear(); });

describe('recoverable Meta queues', () => {
  it('restores claimed Attention without duplicating work already rewritten', async () => {
    const acc = new AttentionAccumulator();
    store.lists.set('xxb:meta:attention:processing', [JSON.stringify(item('a')), JSON.stringify(item('b'))]);
    store.lists.set('xxb:meta:attention', [JSON.stringify(item('b'))]);
    await acc.recoverProcessing();
    expect(store.lists.get('xxb:meta:attention')?.map(raw => JSON.parse(raw).id)).toEqual(['b', 'a']);
    expect(store.lists.has('xxb:meta:attention:processing')).toBe(false);
  });

  it('recovers callbacks and acknowledges only settled ids', async () => {
    const state = new GlobalState();
    const cb = { id: 'cb-1', taskId: 'task-1', chatId: -100, summary: 'done', ok: true, createdAt: 1 };
    store.hashes.set('xxb:meta:callbacks:processing', { 'cb-1': JSON.stringify(cb) });
    expect(await state.drainCallbacks()).toEqual([cb]);
    await state.ackCallbacks(['cb-1']);
    expect(store.hashes.get('xxb:meta:callbacks:processing')).toEqual({});
  });
});
