import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  remove: vi.fn(),
  retract: vi.fn(),
  cfg: {
    BOT_TOKEN: '12345:synthetic',
    MEMORY_PROJECTION_OUTBOX_ENABLED: false,
    MEMORY_HYBRID_ENABLED: true,
    MEMORY_COLLECTION: 'test-vectors',
    MEMORY_EMBED_MODEL: 'test-model',
    MEMORY_SENSITIVE_CHAT_IDS: [] as number[],
  },
}));

vi.mock('../../../src/db/sqlite.js', () => ({ getDb: () => f.db }));
vi.mock('../../../src/env.js', () => ({ env: () => f.cfg }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../../../src/memory/source-store.js', () => ({
  authoritativeMemoryPayload: (payload: Record<string, unknown>) => payload,
  hasMemorySourceAuthority: () => false,
  persistMemorySource: vi.fn(),
  retractMemorySources: f.retract,
}));
vi.mock('@qdrant/js-client-rest', () => ({ QdrantClient: class {
  getCollections = async () => ({ collections: [{ name: 'test-vectors' }] });
  createPayloadIndex = async () => ({});
  delete = f.remove;
} }));
vi.mock('@xenova/transformers', () => ({ env: { cacheDir: '/synthetic-model-cache' }, pipeline: async () => vi.fn() }));

const { deleteMemories } = await import('../../../src/memory/chroma.js');
const { upsertLexical, searchLexical } = await import('../../../src/memory/lexical.js');

const ID = '-100_77';

function seed(): void {
  f.db.prepare('INSERT INTO memory_meta(chroma_id, chat_id, created_at, ref_count) VALUES (?,?,?,0)').run(ID, -100, 1);
  upsertLexical(f.db, ID, -100, '等待遗忘');
}

function metaCount(): number {
  return (f.db.prepare('SELECT COUNT(*) n FROM memory_meta WHERE chroma_id=?').get(ID) as { n: number }).n;
}

beforeEach(() => {
  vi.clearAllMocks();
  f.cfg.MEMORY_PROJECTION_OUTBOX_ENABLED = false;
  f.cfg.MEMORY_HYBRID_ENABLED = true;
  f.db = new Database(':memory:');
  for (const file of ['0030_memory_meta.sql', '0052_memory_protection.sql', '0051_memory_fts.sql']) {
    f.db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  }
  seed();
  f.remove.mockResolvedValue({ status: 'completed' });
});

afterEach(() => f.db.close());

describe('deleteMemories failure isolation', () => {
  it('retains metadata and FTS when Qdrant rejects the delete', async () => {
    f.remove.mockRejectedValueOnce(new Error('qdrant offline'));
    await expect(deleteMemories([ID])).resolves.toBe(0);
    expect(metaCount()).toBe(1);
    expect(searchLexical(f.db, -100, '遗忘', 5)).toHaveLength(1);
  });

  it('times out a hung downstream delete and retains metadata for retry', async () => {
    f.remove.mockImplementationOnce(() => new Promise(() => {}));
    const startedAt = Date.now();
    await expect(deleteMemories([ID], { timeoutMs: 10 })).resolves.toBe(0);
    expect(f.remove).toHaveBeenCalledWith('test-vectors', expect.objectContaining({ wait: true, timeout: 1 }));
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(metaCount()).toBe(1);
  });

  it('keeps outbox metadata until the projection worker confirms remote pruning', async () => {
    f.cfg.MEMORY_PROJECTION_OUTBOX_ENABLED = true;
    await expect(deleteMemories([ID])).resolves.toBe(1);
    expect(f.retract).toHaveBeenCalledWith([ID]);
    expect(f.remove).not.toHaveBeenCalled();
    expect(metaCount()).toBe(1);
  });

  it('honors AbortSignal before touching the downstream store', async () => {
    const controller = new AbortController();
    controller.abort(new Error('shutdown'));
    await expect(deleteMemories([ID], { signal: controller.signal })).resolves.toBe(0);
    expect(f.remove).not.toHaveBeenCalled();
    expect(metaCount()).toBe(1);
  });

  it('honors AbortSignal while a downstream delete is hung', async () => {
    const controller = new AbortController();
    f.remove.mockImplementationOnce(() => new Promise(() => {}));
    const deleting = deleteMemories([ID], { signal: controller.signal });
    controller.abort(new Error('shutdown'));
    await expect(deleting).resolves.toBe(0);
    expect(metaCount()).toBe(1);
    expect(searchLexical(f.db, -100, '遗忘', 5)).toHaveLength(1);
  });

  it('waits for confirmed vector deletion before pruning metadata and FTS', async () => {
    await expect(deleteMemories([ID])).resolves.toBe(1);
    expect(f.remove).toHaveBeenCalledWith('test-vectors', expect.objectContaining({ wait: true, timeout: 5 }));
    expect(metaCount()).toBe(0);
    expect(searchLexical(f.db, -100, '遗忘', 5)).toEqual([]);
  });

  it('keeps metadata when its own delete fails after the vector was pruned', async () => {
    f.db.exec("CREATE TRIGGER fail_meta_delete BEFORE DELETE ON memory_meta BEGIN SELECT RAISE(ABORT, 'locked'); END");
    await expect(deleteMemories([ID])).resolves.toBe(1);
    expect(metaCount()).toBe(1);
    expect(searchLexical(f.db, -100, '遗忘', 5)).toEqual([]);
  });
});
