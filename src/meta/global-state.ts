import type { DispatchTask, MetaSessionDigest, SubagentCallback } from './types.js';
import { logger } from '../shared/logger.js';
import { digestBelongsToChat, isDigestSourceChatId } from './digest-scope.js';
import type { DigestReadScope } from './digest-scope.js';

export type ScopedMetaSessionDigest = MetaSessionDigest & { sourceChatId: number | null };

const MAX_DIGESTS = 40;
const MAX_TASKS = 200;
const MAX_CALLBACKS = 100;
const CALLBACK_KEY = 'xxb:meta:callbacks';
const CALLBACK_PROCESSING_KEY = 'xxb:meta:callbacks:processing';

/** Atomic claim moves callbacks to a recoverable processing hash. */
const CLAIM_CALLBACKS_LUA = `
local key = KEYS[1]
local processing = KEYS[2]
local items = redis.call('LRANGE', key, 0, -1)
redis.call('DEL', key)
for _, item in ipairs(items) do
  local ok, cb = pcall(cjson.decode, item)
  if ok and type(cb) == 'table' and cb.id then
    redis.call('HSET', processing, cb.id, item)
  else
    redis.call('HSET', processing, item, item)
  end
end
return items
`;

export class GlobalState {
  digests: ScopedMetaSessionDigest[] = [];
  tasks = new Map<string, DispatchTask>();
  pendingCallbacks: SubagentCallback[] = [];
  todos: Array<{ id: string; text: string; createdAt: number; sourceChatId?: number }> = [];

  addDigest(text: string, sourceChatId?: number): void {
    this.digests.push({
      at: Date.now(), text: text.slice(0, 2000),
      sourceChatId: isDigestSourceChatId(sourceChatId) ? sourceChatId : null,
    });
    if (this.digests.length > MAX_DIGESTS) this.digests.splice(0, this.digests.length - MAX_DIGESTS);
  }

  recentDigests(n = 8, opts?: DigestReadScope): ScopedMetaSessionDigest[] {
    if (!isDigestSourceChatId(opts?.sourceChatId)) return [];
    const limit = Math.max(1, Math.min(MAX_DIGESTS, n | 0));
    return this.digests.filter((digest) => digestBelongsToChat(digest.sourceChatId, opts.sourceChatId)).slice(-limit);
  }

  putTask(task: DispatchTask): void {
    this.tasks.set(task.id, task);
    if (this.tasks.size > MAX_TASKS) {
      // Map preserves insertion order; tasks are only set (never re-inserted),
      // so the first key is the oldest — no need to sort.
      const oldest = this.tasks.keys().next().value;
      if (oldest) this.tasks.delete(oldest);
    }
  }

  getTask(id: string): DispatchTask | undefined {
    return this.tasks.get(id);
  }

  listTasks(chatId?: number): DispatchTask[] {
    const all = Array.from(this.tasks.values());
    return chatId === undefined ? all : all.filter((t) => t.chatId === chatId);
  }

  enqueueCallback(cb: SubagentCallback): void {
    void this.enqueueCallbackAsync(cb);
  }

  async enqueueCallbackAsync(cb: SubagentCallback): Promise<void> {
    try {
      await this.mirrorCallback(cb);
    } catch {
      this.pendingCallbacks.push(cb);
      if (this.pendingCallbacks.length > MAX_CALLBACKS) {
        this.pendingCallbacks.splice(0, this.pendingCallbacks.length - MAX_CALLBACKS);
      }
    }
  }

  private async mirrorCallback(cb: SubagentCallback): Promise<void> {
    const { getRedis } = await import('../db/redis.js');
    const redis = getRedis();
    await redis
      .multi()
      .lpush(CALLBACK_KEY, JSON.stringify(cb))
      .ltrim(CALLBACK_KEY, 0, MAX_CALLBACKS - 1)
      .exec();
  }

  private async recoverProcessingCallbacks(): Promise<void> {
    const { getRedis } = await import('../db/redis.js');
    const redis = getRedis();
    const [processing, ready] = await Promise.all([
      redis.hgetall(CALLBACK_PROCESSING_KEY),
      redis.lrange(CALLBACK_KEY, 0, -1),
    ]);
    const readyIds = new Set<string>();
    for (const raw of ready) {
      try {
        const cb = JSON.parse(raw) as SubagentCallback;
        if (cb?.id) readyIds.add(cb.id);
      } catch { /* drop */ }
    }
    const restore: string[] = [];
    for (const raw of Object.values(processing)) {
      try {
        const cb = JSON.parse(raw) as SubagentCallback;
        if (cb?.id && !readyIds.has(cb.id)) restore.push(raw);
      } catch { /* drop */ }
    }
    if (restore.length > 0) {
      const pipe = redis.multi();
      for (const raw of restore) pipe.rpush(CALLBACK_KEY, raw);
      pipe.ltrim(CALLBACK_KEY, 0, MAX_CALLBACKS - 1);
      await pipe.exec();
    }
    await redis.del(CALLBACK_PROCESSING_KEY);
  }

  async drainCallbacks(): Promise<SubagentCallback[]> {
    const byId = new Map<string, SubagentCallback>();
    const local = this.pendingCallbacks.splice(0, this.pendingCallbacks.length);
    for (const cb of local) byId.set(cb.id, cb);

    try {
      await this.recoverProcessingCallbacks();
      const { getRedis } = await import('../db/redis.js');
      const redis = getRedis();
      const raw = (await redis.eval(CLAIM_CALLBACKS_LUA, 2, CALLBACK_KEY, CALLBACK_PROCESSING_KEY)) as string[];
      for (const r of raw ?? []) {
        try {
          const cb = JSON.parse(r) as SubagentCallback;
          if (cb?.id) byId.set(cb.id, cb);
        } catch {
          /* drop */
        }
      }
    } catch (err) {
      logger.debug({ err }, 'Callback atomic drain failed — local only');
    }
    return Array.from(byId.values());
  }

  async ackCallbacks(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const { getRedis } = await import('../db/redis.js');
    await getRedis().hdel(CALLBACK_PROCESSING_KEY, ...ids);
  }

  async requeueCallbacks(callbacks: readonly SubagentCallback[]): Promise<void> {
    if (callbacks.length === 0) return;
    const { getRedis } = await import('../db/redis.js');
    const redis = getRedis();
    const pipe = redis.multi();
    for (const cb of callbacks) pipe.rpush(CALLBACK_KEY, JSON.stringify(cb));
    pipe.ltrim(CALLBACK_KEY, 0, MAX_CALLBACKS - 1);
    await pipe.exec();
    await redis.hdel(CALLBACK_PROCESSING_KEY, ...callbacks.map((cb) => cb.id));
  }
}

let _state: GlobalState | null = null;

export function getGlobalState(): GlobalState {
  if (!_state) _state = new GlobalState();
  return _state;
}

export function _resetGlobalState(): void {
  _state = null;
}
