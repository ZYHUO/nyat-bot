import { getMemoryEmbedder } from './embedding.js';
// ────────────────────────────────────────
// 长期记忆向量库客户端 (Qdrant-backed)
// ────────────────────────────────────────
// - 写入：投影 outbox 开启时先落权威正文/意图，再异步投影；旧模式仍异步写入
// - 读取：语义搜索，供 Meta/CodeAct 与 subagent 记忆检索使用
// - Embedding：@xenova/transformers 384-dim，同模型本地引擎或显式配置的独立计算服务。模型由
//   MEMORY_EMBED_MODEL 指定 —— 默认的 all-MiniLM-L6-v2 是**英文单语**模型，对中文
//   实测同义/无关区分度仅 0.14(无关句对 0.72 高于英文同义句对 0.70)，即检索结果
//   接近随机；paraphrase-multilingual-MiniLM-L12-v2 同为 384 维、区分度 0.56。
//   换模型必须整库重嵌入(新旧向量空间不兼容)——见 scripts/reembed-memory.ts，
//   灌进新 collection 再用 MEMORY_COLLECTION 切换，旧库留作回滚。
// - 存储：Qdrant (HNSW + cosine)，进程外但内存/性能远优于旧的 Chroma Python 服务
//   迁移自 ChromaDB；点 id = UUIDv5(`${chatId}_${messageId}`) 以满足 Qdrant id 约束。
// ────────────────────────────────────────

import { QdrantClient } from '@qdrant/js-client-rest';
import { createHash } from 'node:crypto';



import type { FormattedMessage } from '../shared/types.js';
import { logger } from '../shared/logger.js';
import { defaultVisibilityForChat, scrubMemoryHits, type MemoryVisibility, type VisibilityFields } from './visibility.js';
import { incrCounter } from '../metrics/registry.js';
import { env } from '../env.js';
import { isValidConversationScope, resolveConversationScope, samePlatformAccount } from '../shared/privacy-scope.js';
import { inspectOwnerMemorySource, resolveOwnerDmReadContext, type OwnerDmReadContext, type OwnerMemoryPrincipal, type OwnerMemoryProvenance } from '../shared/owner-memory-scope.js';
import { authoritativeMemoryPayload, hasMemorySourceAuthority, persistMemorySource, retractMemorySources } from './source-store.js';
import { drainMemoryProjections } from './projection-worker.js';
import { RRF_K } from './fusion.js';
import type { ConfirmedDeliveryPart } from '../shared/delivery-result.js';
import { createMessageEventIdentity } from '../shared/event-identity.js';
import { findMessageRef } from '../platform/identity-store.js';
import { fromTelegramChatId } from '../platform/identity.js';

/**
 * A semantic-search result carrying its relevance score (0..1, higher = closer).
 * Qdrant returns cosine similarity directly (normalized embeddings ⇒ ~[0,1]); we
 * clamp it to [0,1]. Optional so callers that don't need it can ignore it.
 */
export type ScoredMessage = FormattedMessage & VisibilityFields & {
  score?: number;
  vectorScore?: number;
  lexicalRank?: number;
  fusedScore?: number;
};

type LexicalMemoryHit = ScoredMessage & { lexicalRank: number };

/** Separate owner audience; source fields are never relabelled as public/current. */
export type OwnerMemoryHit = ScoredMessage & { sourceChatId: number; ownerRecall: OwnerMemoryProvenance };

const VECTOR_SIZE = 384;
export { findEmbedOnnxWeights, findMissingEmbedJson } from './embedding-weights.js';
/** 去重查询的硬超时。写入是 fire-and-forget,但仍然跑在消息处理的任务里。 */
const DEDUP_TIMEOUT_MS = 300;
/** 混合检索时每一路的超取倍数 —— 融合后才截到 topK,单路取满 topK 会让融合无从选择。 */
const HYBRID_OVERFETCH = 2;
/**
 * 自动注入 prompt 的相关性硬地板。独立于 MEMORY_MIN_SCORE,且**不可通过 env 调低** ——
 * 后者默认 0(纯 topK),若注入路径跟着它走,语义就变成"从本会话历史随机抽几条贴进
 * prompt"。生产实测:同会话随机两条的相似度 p90 = 0.470,真实命中第 1 名 p10 = 0.635。
 */
const INJECTION_MIN_SCORE_FLOOR = 0.5;

/**
 * Collection 名走 env,好让"重嵌入到新库 → 切换 → 保留旧库回滚"成为改一行配置的事。
 * 读取点都走这个函数(而不是模块常量),这样测试 mock env() 就能生效;运行时改动需重启,
 * 因为 getStore() 会把首次解析的结果连同 client 一起 memo 住。
 */
function collectionName(): string {
  return env().MEMORY_COLLECTION;
}

// Deterministic mid → Qdrant point id. Qdrant ids must be uint64 or UUID, but our
// natural key is the string `${chatId}_${messageId}`, so map it to a stable UUIDv5
// (no external dep). memorizeMessage + deleteMemories + the migration all agree.
const ID_NAMESPACE = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'); // RFC4122 URL ns
export function midToPointId(mid: string): string {
  const h = Buffer.from(
    createHash('sha1').update(ID_NAMESPACE).update(mid, 'utf8').digest().subarray(0, 16),
  );
  h[6] = (h[6]! & 0x0f) | 0x50; // version 5
  h[8] = (h[8]! & 0x3f) | 0x80; // RFC4122 variant
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// Lazy singletons
let _client: QdrantClient | undefined;
let _ready: Promise<QdrantClient> | undefined;
export function warmEmbedder(): void {
  void getMemoryEmbedder().catch(() => { /* Lazy loads retry on the next call. */ });
}
const getEmbedder = getMemoryEmbedder;

// ── Qdrant client + collection ───────────────────────────

function client(): QdrantClient {
  if (!_client) {
    // env() 校验过 QDRANT_PORT(非法值启动期就报错,不会再连到 NaN 端口)。
    const e = env();
    _client = new QdrantClient({ host: e.QDRANT_HOST, port: e.QDRANT_PORT, https: false });
  }
  return _client;
}

/** Ensure the collection (+ payload indexes) exists; returns the client. */
function getStore(): Promise<QdrantClient> {
  if (_ready) return _ready;
  _ready = (async () => {
    const c = client();
    const { collections } = await c.getCollections();
    if (!collections.some((col) => col.name === collectionName())) {
      await c.createCollection(collectionName(), {
        // Scalar int8 quantization: keep the quantized vectors in RAM for fast ANN,
        // offload the float32 originals to disk; search rescores from disk to keep
        // recall near-lossless. ~4x less RAM for the vector data.
        vectors: { size: VECTOR_SIZE, distance: 'Cosine', on_disk: true },
        quantization_config: {
          scalar: { type: 'int8', quantile: 0.99, always_ram: true },
        },
      });
      // Index chatId so the per-chat filter is a fast pre-filter, not a scan.
      await c.createPayloadIndex(collectionName(), {
        field_name: 'chatId', field_schema: 'integer', wait: true,
      });
      logger.info({ host: env().QDRANT_HOST, port: env().QDRANT_PORT }, 'Qdrant collection created');
    }
    // 机制1/4:uid index 支撑 per-user 跨上下文检索(searchMemoryByUser)。
    // 幂等——已存在的 collection(首建分支不跑)也要补建;createPayloadIndex
    // 对已有 index 是 no-op,包 try/catch 防并发/竞态噪声。
    await ensurePayloadIndex(c, 'uid', 'integer');
    logger.info({ host: env().QDRANT_HOST, port: env().QDRANT_PORT }, 'Qdrant collection ready');
    return c;
  })().catch((err) => {
    _ready = undefined; // allow retry
    throw err;
  });
  return _ready;
}

/** 幂等建 payload index(已存在则 no-op;失败仅告警,不阻断)。 */
async function ensurePayloadIndex(
  c: QdrantClient,
  field: string,
  schema: 'integer' | 'keyword',
): Promise<void> {
  try {
    await c.createPayloadIndex(collectionName(), {
      field_name: field, field_schema: schema, wait: true,
    });
  } catch (err) {
    logger.debug({ err, field }, 'createPayloadIndex non-fatal (likely already exists)');
  }
}

// ── Public API ────────────────────────────────────────────

/**
 * Store a message into long-term memory.
 * Call fire-and-forget from pipeline — never awaited on the hot path.
 */
export async function memorizeMessage(
  chatId: number,
  msg: FormattedMessage,
  /** 机制1:覆盖默认 visibility(如频道帖显式传 'public');默认按会话私密性推断。 */
  visibilityOverride?: MemoryVisibility,
): Promise<void> {
  const sourceScope = resolveConversationScope(chatId);
  if (!sourceScope) return;
  const text = msg.textContent || msg.captionContent || '';
  if (!text.trim() || msg.isBot) return;
  if (env().MEMORY_PROJECTION_OUTBOX_ENABLED === true) {
    persistMemorySource(chatId, msg, visibilityOverride);
    return;
  }

  // 装载 embedding / 建 collection / 写 Qdrant 曾经共用一个 try/catch，于是它们全被
  // 记成同一条 `Memory write failed (non-critical)`。后果就是一次彻底的误诊：上面那段
  // 注释（和 chroma-write-retry.test.ts 的头注）都以为这些报错是**本地 Qdrant 抖**。
  // 2026-09-21 的实测把 2280 条按 err.stack 分类后正好相反：
  //   ① 2270 条是 @xenova/transformers 的 stack（getModelFile / AutoModel.from_pretrained），
  //      因为 onnx 权重从未缓存，每次启动都去 huggingface.co 重拉，而本机 TLS 隧道
  //      5 秒一断；undici 的 `terminated: other side closed` 栈里是 **TLSSocket**
  //      ——Qdrant 是明文 HTTP，只可能报 Socket。
  //   ② 只有 10 条栈里有 @qdrant/js-client-rest 的 upsert 帧。
  // 所以：不是"Qdrant 写失败"，而是"embedding 装不上"。分阶段报，各打各的标签。
  let embed: (texts: string[]) => Promise<number[][]>;
  try {
    embed = await getEmbedder();
  } catch (err) {
    logger.warn({ err, chatId, stage: 'embedder' }, 'Memory embedding unavailable (non-critical)');
    return;
  }
  let store: QdrantClient;
  try {
    store = await getStore();
  } catch (err) {
    logger.warn({ err, chatId, stage: 'store' }, 'Memory store unavailable (non-critical)');
    return;
  }
  let vector: number[] | undefined;
  try {
    [vector] = await embed([text]);
  } catch (err) {
    logger.warn({ err, chatId, messageId: msg.messageId, stage: 'embed' }, 'Memory embedding failed (non-critical)');
    return;
  }
  if (!vector) return;

  try {
    const mid = `${chatId}_${msg.messageId}`;

    // 近重复合并:群聊里「哈哈哈」「+1」「同问」会被原样存成几万条独立记忆,
    // 既撑大索引又挤占 topK 预算。命中已有近邻时不新增点,改为把它的 ref_count 顶上去
    // —— 语义上"这件事又被说了一次"本就该是强化,而不是复制。
    // 复用上面已算好的 vector,不额外 embed;整段套硬超时,绝不阻塞消息处理。
    if (env().MEMORY_DEDUP_ENABLED) {
      const dup = await findNearDuplicate(store, chatId, vector);
      if (dup) {
        try {
          const { recordMemoryReferenced } = await import('./importance.js');
          recordMemoryReferenced([dup]);
        } catch { /* non-critical */ }
        logger.debug({ chatId, messageId: msg.messageId, mergedInto: dup }, 'memory near-duplicate merged');
        return;
      }
    }
    // 机制1:无条件写 visibility + sourceChatId(前向兼容,让数据先积累;
    // scrub 由 MEMORY_VISIBILITY_ENABLED 门控,不影响默认锁 chatId 的检索)。
    const visibility: MemoryVisibility = visibilityOverride ?? defaultVisibilityForChat(chatId);
    // Importance sidecar — track creation for later scoring / forgetting
    try {
      const { recordMemoryCreated } = await import('./importance.js');
      recordMemoryCreated(mid, chatId, msg.timestamp);
    } catch { /* non-critical */ }
    // 向量写入套重试。这里的瞬断(重试)针对的是**真的** Qdrant 写失败 —— 实测
    // 2270/2280 的告警不是这个来源，别因为这条注释再把 embedding 的失败当 Qdrant。
    // 之所以进得了这个 catch 就重试：点 id 是 UUIDv5(`${chatId}_${messageId}`) 的
    // 确定性映射，所以重试是**幂等覆盖**，绝不产生重复点（见
    // chroma-write-retry.test.ts 里"重试写的是同一个 id"那条）。
    //
    // 只包向量这一路：词法索引走 SQLite，且 writeLexical 内部已经自己吞异常
    // （它的失败本来就是 non-fatal），再套一层重试是死代码。
    // 向量写成功了才写词法 —— 反过来会让 BM25 看见一条向量库没有的记忆。
    await withQdrantRetry(() => store.upsert(collectionName(), {
      wait: false,
      points: [{
        id: midToPointId(mid),
        vector,
        payload: {
          mid, chatId, messageId: msg.messageId, uid: msg.uid,
          username: msg.username, fullName: msg.fullName, timestamp: msg.timestamp,
          role: msg.role, text, visibility, sourceChatId: chatId,
          sourcePlatform: sourceScope.platform,
          ...(sourceScope.accountId ? { sourceAccountId: sourceScope.accountId } : {}),
        },
      }],
    }));
    // 词法索引与向量库必须同生同灭 —— 只写一边会让 BM25 与向量两路看到不同的库。
    await writeLexical(mid, chatId, text);
  } catch (err) {
    logger.warn({ err, chatId, messageId: msg.messageId, stage: 'vector-write' }, 'Memory write failed (non-critical)');
  }
}

/** Only called inside the actual sender-ACK bookkeeping loop, never for plans or
 * historical backfills. A normal FormattedMessage cannot grant itself provenance.
 */
export async function memorizeAcknowledgedDelivery(chatId: number, part: ConfirmedDeliveryPart): Promise<void> {
  const scope = resolveConversationScope(chatId);
  if (!scope?.accountId || !Number.isSafeInteger(part.messageId) || part.messageId <= 0) throw new Error('memory_delivery_identity_unproven');
  const ref = scope.platform === 'qq' ? findMessageRef(chatId, part.messageId)
    : { conversation: fromTelegramChatId(scope.accountId, chatId), id: String(part.messageId) };
  if (!ref) throw new Error('memory_delivery_identity_unmapped');
  const now = Date.now();
  await memorizeMessage(chatId, { role: 'assistant', uid: 0, username: '', fullName: '',
    timestamp: Math.floor(now / 1000), messageId: part.messageId, textContent: part.text, isForwarded: false,
    eventIdentity: createMessageEventIdentity({ ref, occurredAt: null, receivedAt: now }),
  });
}

/**
 * Qdrant 写的短重试。只对**连接级瞬断**重试，别的一律立刻抛——
 * 内容是自己的问题（payload 非法/维度不对），重试只是翻倍同样的错。
 *
 * 三次尝试、退避 150/400ms。再失败就上抛给 memorizeMessage 的 catch
 * （那条 warn 仍然会打，所以失败不会变安静，只是不再一抖就丢）。
 */
async function withQdrantRetry<T>(fn: () => Promise<T>): Promise<T> {
  const delays = [0, 150, 400];
  let lastErr: unknown;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]! > 0) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err)) throw err;
      logger.debug({ attempt: i + 1, err: err instanceof Error ? err.message : String(err) }, 'qdrant write transient — retrying');
    }
  }
  throw lastErr;
}

/** 连接级瞬断：值得重试的那一类。 */
function isTransientNetworkError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /terminated|other side closed|ECONNRESET|ECONNREFUSED|Connect Timeout|socket disconnected|fetch failed|UND_ERR/i.test(m);
}

/**
 * 找同 chat 内的近重复。返回被合并到的 mid,没有则 null。
 * 这是**热路径**(每条消息都走),所以套硬超时:超时就当没有重复、正常写入 ——
 * 宁可多存一条,也不能让去重把消息处理卡住。
 */
async function findNearDuplicate(
  store: QdrantClient,
  chatId: number,
  vector: number[],
): Promise<string | null> {
  const threshold = env().MEMORY_DEDUP_THRESHOLD;
  try {
    const hits = await Promise.race([
      // 超时赢了的场景下底层 search 仍在后台跑;挂 catch 把它迟到的 reject 消化掉,
      // 否则变成一个 unhandled rejection(结果本就被丢弃,catch 代价为零)。
      store.search(collectionName(), {
        vector,
        limit: 1,
        filter: { must: [{ key: 'chatId', match: { value: chatId } }] },
        with_payload: true,
        params: { quantization: { rescore: true, oversampling: 2.0 } },
      }).catch(() => [] as never[]),
      new Promise<never[]>((resolve) => setTimeout(() => resolve([]), DEDUP_TIMEOUT_MS)),
    ]);
    const top = hits[0];
    if (!top || typeof top.score !== 'number' || top.score < threshold) return null;
    const mid = (top.payload ?? {})['mid'];
    return typeof mid === 'string' ? mid : null;
  } catch (err) {
    logger.debug({ err, chatId }, 'near-duplicate check failed (non-critical)');
    return null;
  }
}

/** 写 FTS 词法索引。非关键路径:失败只告警,不影响向量库那份已经写成功的记忆。 */
async function writeLexical(mid: string, chatId: number, text: string): Promise<void> {
  if (!env().MEMORY_HYBRID_ENABLED) return;
  try {
    const [{ getDb }, { upsertLexical }] = await Promise.all([
      import('../db/sqlite.js'),
      import('./lexical.js'),
    ]);
    upsertLexical(getDb(), mid, chatId, text);
  } catch (err) {
    logger.debug({ err, mid }, 'lexical index write failed (non-critical)');
  }
}

/**
 * Semantic search — returns FormattedMessage-shaped results from long-term memory.
 * Has a hard timeout to avoid slowing down the reply pipeline.
 */
export async function searchMemory(
  chatId: number,
  query: string,
  topK = 8,
  timeoutMs = 500,
): Promise<ScoredMessage[]> {
  if (!query.trim() || !isValidConversationScope(chatId)) return [];

  try {
    const result = await Promise.race([
      // 同上:超时胜出时 inner 仍在后台跑,reject 需被消化,不能漏成 unhandled rejection。
      _searchMemoryInner(chatId, query, topK).catch(() => [] as ScoredMessage[]),
      new Promise<ScoredMessage[]>((resolve) =>
        setTimeout(() => resolve([]), timeoutMs)
      ),
    ]);
    return result;
  } catch (err) {
    logger.debug({ err, chatId }, 'Memory search failed (non-critical)');
    return [];
  }
}

async function _searchMemoryInner(
  chatId: number,
  query: string,
  topK: number,
): Promise<ScoredMessage[]> {
  const hybrid = env().MEMORY_HYBRID_ENABLED;
  // 混合时每路多取:融合要靠名次交叉,单路只取 topK 会让第二路没有发言权。
  const perPath = hybrid ? topK * HYBRID_OVERFETCH : topK;

  const [embed, store] = await Promise.all([getEmbedder(), getStore()]);
  const [vector] = await embed([query]);
  if (!vector) return [];

  const hits = await store.search(collectionName(), {
    vector,
    limit: perPath,
    filter: { must: [{ key: 'chatId', match: { value: chatId } }] },
    with_payload: true,
    // Under int8 quantization: over-fetch on the quantized index, then re-rank the
    // candidates with the original (on-disk) vectors → near-lossless recall.
    params: { quantization: { rescore: true, oversampling: 2.0 } },
  });

  const semantic: ScoredMessage[] = [];
  for (const hit of hits) {
    const m = hitToMessage(hit);
    // A backend filter is not provenance: damaged/imported payloads can disagree
    // with it. Local recall must never turn a foreign hit into a current message.
    if (m?.sourceChatId === chatId) semantic.push(m);
  }
  const localSemantic = scrubMemoryHits(semantic, chatId).kept;

  if (!hybrid) return applyMinScore(localSemantic, { chatId }).slice(0, topK);

  // 词法路:384 维小模型对专有名词/黑话/型号天然弱,BM25 正好补这一块。
  const lexical = await lexicalPath(store, chatId, query, perPath);
  if (lexical.length === 0) return applyMinScore(localSemantic, { chatId }).slice(0, topK);

  // 阈值只施加于语义路 —— 词法路没有可比的 [0,1] 分数,拿余弦阈值卡它没有意义。
  const filteredSemantic = applyMinScore(localSemantic, { chatId });
  return fuseHybridHits(filteredSemantic, lexical, topK);
}

function fuseHybridHits(semantic: ScoredMessage[], lexical: LexicalMemoryHit[], limit: number): ScoredMessage[] {
  const semanticByKey = new Map(semantic.map(hit => [memoryHitKey(hit), hit]));
  const lexicalByKey = new Map(lexical.map(hit => [memoryHitKey(hit), hit]));
  const fusedScore = new Map<string, number>();
  for (const list of [semantic, lexical]) {
    const seen = new Set<string>();
    let rank = 0;
    for (const hit of list) {
      const key = memoryHitKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      rank += 1;
      fusedScore.set(key, (fusedScore.get(key) ?? 0) + 1 / (RRF_K + rank));
    }
  }
  return [...new Set([...semanticByKey.keys(), ...lexicalByKey.keys()])]
    .map(key => {
      const vector = semanticByKey.get(key);
      const lexicalHit = lexicalByKey.get(key);
      const base = vector ?? lexicalHit!;
      return {
        ...base,
        score: vector?.score,
        ...(vector?.vectorScore !== undefined ? { vectorScore: vector.vectorScore } : {}),
        ...(lexicalHit ? { lexicalRank: lexicalHit.lexicalRank } : {}),
        fusedScore: fusedScore.get(key)!,
      } satisfies ScoredMessage;
    })
    .sort((a, b) => (b.fusedScore ?? 0) - (a.fusedScore ?? 0)
      || (b.vectorScore ?? -1) - (a.vectorScore ?? -1)
      || (a.lexicalRank ?? 0) - (b.lexicalRank ?? 0))
    .slice(0, limit);
}

function memoryHitKey(hit: ScoredMessage): string {
  return `${hit.sourceChatId}_${hit.messageId}`;
}

/**
 * BM25 一路:FTS5 只存 id,所以命中后要回 Qdrant 取 payload 才能拼成 ScoredMessage。
 * 全程非关键 —— 任何一步失败就返回空,退化成纯向量检索。
 */
async function lexicalPath(
  store: QdrantClient,
  chatId: number,
  query: string,
  limit: number,
): Promise<LexicalMemoryHit[]> {
  try {
    const [{ getDb }, { searchLexical }] = await Promise.all([
      import('../db/sqlite.js'),
      import('./lexical.js'),
    ]);
    const rows = searchLexical(getDb(), chatId, query, limit);
    if (rows.length === 0) return [];

    const points = await store.retrieve(collectionName(), {
      ids: rows.map((r) => midToPointId(r.chromaId)),
      with_payload: true,
    });
    // retrieve 不保证顺序,而 RRF 吃的是名次 —— 必须按 BM25 的原始排序还原。
    const byMid = new Map<string, ScoredMessage>();
    for (const p of points) {
      const m = hitToMessage(p as { payload?: Record<string, unknown> | null; score?: number });
      const authoritative = authoritativeMemoryPayload((p.payload ?? {}) as Record<string, unknown>);
      const mid = authoritative?.['mid'];
      const projectedId = authoritative?.['projectionId'];
      if (m?.sourceChatId === chatId && typeof mid === 'string'
        && mid === `${chatId}_${m.messageId}`) {
        if (typeof projectedId === 'string') {
          if (p.id === midToPointId(projectedId)) byMid.set(projectedId, m);
        } else byMid.set(mid, m);
      }
    }
    const local = rows.flatMap((r) => {
      const message = byMid.get(r.chromaId);
      return message ? [{ ...message, lexicalRank: r.rank }] : [];
    });
    return scrubMemoryHits(local, chatId).kept;
  } catch (err) {
    logger.debug({ err, chatId }, 'lexical path failed (non-critical, falling back to vector-only)');
    return [];
  }
}

/**
 * 相关性下限。原先是纯 topK 无阈值 —— 那不是"检索不到就不注入",而是**无论多不相关
 * 都稳定注入 topK 条**,冷门话题下等于持续往 prompt 里灌噪声(既误导模型又烧 token)。
 *
 * 默认 0 = 保持旧行为,换模型与调阈值分成两次改动,出问题才分得清是谁的锅。
 * 阈值必须在换完模型之后、用真实语料标定 —— 旧的英文单语模型下中文相似度普遍虚高
 * (无关句对 0.72),任何在旧空间里选的阈值搬到新空间都是错的。
 */
function applyMinScore<T extends ScoredMessage>(hits: T[], ctx: Record<string, unknown>): T[] {
  const min = env().MEMORY_MIN_SCORE;
  if (min <= 0) return hits;
  const kept = hits.filter((m) => (m.score ?? 0) >= min);
  const dropped = hits.length - kept.length;
  // 计数器而非日志:生产是 LOG_LEVEL=info,debug 根本不落盘 —— 只写 debug 等于
  // 开了一个看不见效果的开关,阈值调高调低都无从判断。计数器走 /metrics。
  //
  // kept 无条件记(不能塞进 `if (dropped > 0)`):否则"一条都没滤掉"的检索完全
  // 不留痕,分母缺失,滤除率就没法算 —— 那正是判断阈值定得高不高的唯一依据。
  incrCounter('memory_hits_kept_total', {}, kept.length);
  if (dropped > 0) {
    incrCounter('memory_hits_filtered_total', { reason: 'below_min_score' }, dropped);
    logger.debug({ ...ctx, min, dropped, kept: kept.length }, 'memory hits below MEMORY_MIN_SCORE');
  }
  return kept;
}

/** Qdrant hit → ScoredMessage(带 visibility/sourceChatId);无文本返回 null。 */
function hitToMessage(hit: { payload?: Record<string, unknown> | null; score?: number }): ScoredMessage | null {
  const meta = authoritativeMemoryPayload((hit.payload ?? {}) as Record<string, unknown>);
  if (!meta) return null;
  // payload 来自外部存储,不做盲 cast:类型不符时回退默认值,uid 拿不到真实数字就
  // 归 0(与真实 uid=0 无法区分,但 payload 损坏时总好过把一个字符串当 number 用)。
  const asNum = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const asStr = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : undefined;
  const doc = asStr(meta['text']);
  if (!doc) return null;
  const validChatId = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value !== 0;
  // Historical chatId is an explicit source; absence of both is not. An invalid
  // or conflicting *present* source must not be repaired by a different field.
  const rawSource = meta['sourceChatId'];
  const rawChat = meta['chatId'];
  if (rawSource !== undefined && !validChatId(rawSource)) return null;
  if (rawChat !== undefined && !validChatId(rawChat)) return null;
  if (rawSource !== undefined && rawChat !== undefined && rawSource !== rawChat) return null;
  const sourceChatId = rawSource ?? rawChat;
  if (!validChatId(sourceChatId)) return null;
  const sourcePlatform = meta['sourcePlatform'];
  const sourceAccountId = meta['sourceAccountId'];
  if (sourcePlatform !== undefined && sourcePlatform !== 'telegram' && sourcePlatform !== 'qq') return null;
  if (sourceAccountId !== undefined && (typeof sourceAccountId !== 'string' || !/^[1-9]\d*$/.test(sourceAccountId))) return null;
  // Qdrant Cosine returns similarity directly (higher = closer); clamp to [0,1].
  const score = typeof hit.score === 'number'
    ? Math.max(0, Math.min(1, hit.score))
    : undefined;
  const rawVis = meta['visibility'];
  const visibility = (rawVis === 'private' || rawVis === 'contextual' || rawVis === 'public')
    ? rawVis
    : undefined;
  return {
    role: meta['role'] === 'assistant' ? 'assistant' : 'user',
    uid: asNum(meta['uid']) ?? 0,
    username: asStr(meta['username']) ?? '',
    fullName: asStr(meta['fullName']) ?? '',
    timestamp: asNum(meta['timestamp']) ?? 0,
    messageId: asNum(meta['messageId']) ?? 0,
    textContent: doc,
    isForwarded: false,
    score,
    ...(score !== undefined ? { vectorScore: score } : {}),
    visibility,
    sourceChatId,
    ...(sourcePlatform !== undefined ? { sourcePlatform } : {}),
    ...(sourceAccountId !== undefined ? { sourceAccountId } : {}),
  };
}

type OwnerMemoryFilter = NonNullable<Parameters<QdrantClient['search']>[1]['filter']>;

function ownerMemoryFilter(principal: OwnerMemoryPrincipal): OwnerMemoryFilter {
  const dm = { should: [{ key: 'chatId', match: { value: principal.dmChatId } },
    { key: 'sourceChatId', match: { value: principal.dmChatId } }] };
  const ownerWords = { must: [{ key: 'uid', match: { value: principal.uid } },
    { key: 'role', match: { value: 'user' } },
    { should: [dm, { key: 'chatId', range: { lt: 0 } }, { key: 'sourceChatId', range: { lt: 0 } }] }] };
  const ownBotReply = principal.botUid === null ? [] : [{ must: [dm,
    { key: 'uid', match: { value: principal.botUid } }, { key: 'role', match: { value: 'assistant' } },
    // A legacy Telegram assistant row cannot prove which bot authored it.
    ...(principal.platform === 'telegram' ? [{ key: 'sourceAccountId', match: { value: principal.accountId } }] : [])] }];
  return {
    must: [
      { should: [ownerWords, ...ownBotReply] },
      { should: [{ key: 'sourcePlatform', match: { value: principal.platform } }, { is_empty: { key: 'sourcePlatform' } }] },
      { should: [{ key: 'sourceAccountId', match: { value: principal.accountId } }, { is_empty: { key: 'sourceAccountId' } }] },
    ],
    must_not: (env().MEMORY_SENSITIVE_CHAT_IDS ?? []).flatMap(chatId => [
      { key: 'chatId', match: { value: chatId } }, { key: 'sourceChatId', match: { value: chatId } },
    ]),
  };
}

/**
 * Linked recall for the authenticated owner's private recipient only. This does
 * not change ordinary public/cross-context permissions, write payloads, or give
 * the owner access to other people's DMs or arbitrary group conversation text.
 */
export async function searchOwnerMemory(
  boundChatId: number,
  query: string,
  topK = 5,
  timeoutMs = 1000,
  requesterUid?: number,
): Promise<OwnerMemoryHit[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const context = resolveOwnerDmReadContext(boundChatId, requesterUid);
    if (!context || !query.trim()) return [];
    const limit = Number.isFinite(topK) ? Math.min(10, Math.max(1, Math.trunc(topK))) : 5;
    const timeout = Number.isFinite(timeoutMs) ? Math.min(3000, Math.max(50, timeoutMs)) : 1000;
    return await Promise.race([
      searchOwnerMemoryInner(context, query.slice(0, 500), limit).catch(() => [] as OwnerMemoryHit[]),
      new Promise<OwnerMemoryHit[]>(resolve => { timer = setTimeout(() => resolve([]), timeout); }),
    ]);
  } catch {
    // Do not log queries, records or credentials on a failure of a private read.
    logger.debug({ chatId: boundChatId }, 'owner memory search unavailable');
    return [];
  } finally { if (timer) clearTimeout(timer); }
}

async function searchOwnerMemoryInner(context: OwnerDmReadContext, query: string, topK: number): Promise<OwnerMemoryHit[]> {
  const [embed, store] = await Promise.all([getEmbedder(), getStore()]);
  const [vector] = await embed([query]);
  if (!vector) return [];
  const batches = await Promise.all(context.principals.map(principal => store.search(collectionName(), {
    vector, limit: topK * 3, filter: ownerMemoryFilter(principal), with_payload: true,
    params: { quantization: { rescore: true, oversampling: 2.0 } },
  }).catch(() => [])));
  const byMessage = new Map<string, OwnerMemoryHit>();
  const floor = Math.max(Number(env().MEMORY_MIN_SCORE) || 0, INJECTION_MIN_SCORE_FLOOR);
  for (const batch of batches) for (const hit of batch) {
    const row = hitToMessage(hit);
    // Do not normalize an absent/unknown payload role into an authenticated author.
    if (!row || (hit.payload?.['role'] !== 'user' && hit.payload?.['role'] !== 'assistant')
      || !Number.isSafeInteger(row.messageId) || row.messageId <= 0
      || typeof row.score !== 'number' || !Number.isFinite(row.score) || row.score < floor) continue;
    const ownerRecall = inspectOwnerMemorySource(row, context);
    if (!ownerRecall) continue;
    const key = `${ownerRecall.sourceChatId}:${row.messageId}`;
    const previous = byMessage.get(key);
    if (!previous || (previous.score ?? 0) < row.score) byMessage.set(key, { ...row, sourceChatId: ownerRecall.sourceChatId, ownerRecall });
  }
  return [...byMessage.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
}

/**
 * 机制4:per-uid 跨上下文记忆检索(旁路,不锁 chatId)。filter 改按 uid,
 * 返回强制过 scrubMemoryHits(boundChatId)。跨会话只允许来源明确、同平台账号的
 * public 记录；contextual 留在原会话，私聊和敏感来源不能跨出。
 *
 * **双 flag fail-closed 在本函数内收口**(不再靠调用方自觉)。原先的约定是"仅
 * MEMORY_CROSS_CONTEXT_ENABLED && MEMORY_VISIBILITY_ENABLED 同开时才应由调用方启用",
 * 旧 retriever 已退役删除；subagent 的 host-api.recallPerson 仍必须遵守同一 visibility 规则 ——
 * 当时 scrubMemoryHits 在 MEMORY_VISIBILITY_ENABLED=false 时曾是空操作，于是
 * 任意群成员可让 CodeAct 模型对任意 uid 调 recallPerson,把受害者 DM 原文取回并念到群里。
 * 现在 scrub 永不关闭；两个 feature flag 只控制是否启用跨上下文召回。
 */
export async function searchMemoryByUser(
  uid: number,
  query: string,
  boundChatId: number,
  topK = 8,
  timeoutMs = 500,
): Promise<ScoredMessage[]> {
  const e = env();
  if (!e.MEMORY_CROSS_CONTEXT_ENABLED || !e.MEMORY_VISIBILITY_ENABLED) return [];
  // 负数 uid = sender_chat(匿名管理员/频道),不是真实的人,不做 per-person 检索。
  if (!query.trim() || !Number.isSafeInteger(uid) || uid <= 0
    || !samePlatformAccount(uid, boundChatId)) return [];
  try {
    return await Promise.race([
      _searchMemoryByUserInner(uid, query, boundChatId, topK),
      new Promise<ScoredMessage[]>((resolve) => setTimeout(() => resolve([]), timeoutMs)),
    ]);
  } catch (err) {
    logger.debug({ err, uid }, 'per-user memory search failed (non-critical)');
    return [];
  }
}

async function _searchMemoryByUserInner(
  uid: number,
  query: string,
  boundChatId: number,
  topK: number,
): Promise<ScoredMessage[]> {
  const targetScope = resolveConversationScope(boundChatId);
  if (!targetScope?.accountId) return [];
  const [embed, store] = await Promise.all([getEmbedder(), getStore()]);
  const [vector] = await embed([query]);
  if (!vector) return [];

  // 多取一些候选,scrub 掉跨界私密后仍够 topK。
  const hits = await store.search(collectionName(), {
    vector,
    limit: topK * 3,
    filter: {
      must: [{ key: 'uid', match: { value: uid } },
        { key: 'visibility', match: { value: 'public' satisfies MemoryVisibility } },
        { key: 'sourcePlatform', match: { value: targetScope.platform } },
        { key: 'sourceAccountId', match: { value: targetScope.accountId } }],
      // Database filters require public provenance before retrieval; the JS
      // boundary still verifies source IDs and sensitive-chat policy per hit.
      must_not: [{ key: 'visibility', match: { value: 'private' satisfies MemoryVisibility } }],
    },
    with_payload: true,
    params: { quantization: { rescore: true, oversampling: 2.0 } },
  });

  const raw: ScoredMessage[] = [];
  for (const hit of hits) {
    const m = hitToMessage(hit);
    // review #7:同会话命中由 semantic 路覆盖,这里只要"别的场景"的 —— 在
    // scrub/slice **之前**就剔除,否则本会话记忆挤占 topK 预算、跨上下文召回饿死。
    if (m && m.uid === uid && m.sourceChatId !== boundChatId) raw.push(m);
  }
  // 阈值放在 scrub **之前**:低分噪声不该先占掉 topK 预算再被裁掉。
  const scored = applyMinScore(raw, { uid, boundChatId });
  // R1 读隔离:剔除跨界私密(DM private / 敏感群来源)。
  const { kept, dropped } = scrubMemoryHits(scored, boundChatId);
  if (dropped > 0) {
    // info 级:隐私防线真的挡下了跨界私密(DM/敏感群)内容 —— 生产可观测。
    logger.info({ uid, boundChatId, dropped, kept: kept.length }, 'per-user memory scrubbed cross-context private');
  }
  return kept.slice(0, topK);
}

/**
 * Prompt recall stays in the current proven conversation, including its own
 * private memory. Privacy is a source boundary, not a ban on remembering a DM
 * inside that DM. Unknown/conflicting sources are rejected by searchMemory;
 * relevance still needs a real score above the automatic-injection floor.
 */
export async function searchMemoryForInjection(
  chatId: number,
  query: string,
  topK = 4,
  timeoutMs = 400,
): Promise<ScoredMessage[]> {
  if (!query.trim()) return [];

  const hits = await searchMemory(chatId, query, topK, timeoutMs);
  if (hits.length === 0) return [];

  const floor = Math.max(env().MEMORY_MIN_SCORE, INJECTION_MIN_SCORE_FLOOR);
  const kept = hits.filter((m) => {
    // Local source proof is required even for public records.
    if (m.sourceChatId !== chatId) return false;
    return (typeof m.vectorScore === 'number' && m.vectorScore >= floor)
      || (typeof m.lexicalRank === 'number' && Number.isFinite(m.lexicalRank));
  });

  const dropped = hits.length - kept.length;
  if (dropped > 0) {
    incrCounter('memory_injection_dropped_total', {}, dropped);
    // info 级:这是隐私防线的实际拦截量,必须在生产可见(生产 LOG_LEVEL=info)。
    logger.info({ chatId, dropped, kept: kept.length, floor }, 'memory injection guard dropped hits');
  }
  return kept;
}

export interface DeleteMemoriesOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

class MemoryDeleteTimeout extends Error {}

function throwIfDeleteAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('memory_delete_aborted');
}

/** Bound the await even when a client does not expose per-request cancellation. */
async function boundedMemoryDelete<T>(operation: () => Promise<T>, options: DeleteMemoriesOptions): Promise<T> {
  throwIfDeleteAborted(options.signal);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      onAbort = () => reject(options.signal?.reason ?? new Error('memory_delete_aborted'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => reject(new MemoryDeleteTimeout('memory_delete_timeout')), timeoutMs);
    });
    const result = await Promise.race([operation(), deadline]);
    throwIfDeleteAborted(options.signal);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
  }
}

/** Delete memory entries by their string id (`${chatId}_${messageId}`). */
export async function deleteMemories(ids: string[], options: DeleteMemoriesOptions = {}): Promise<number> {
  if (ids.length === 0) return 0;
  try {
    throwIfDeleteAborted(options.signal);
    if (env().MEMORY_PROJECTION_OUTBOX_ENABLED === true || hasMemorySourceAuthority()) retractMemorySources(ids);
    throwIfDeleteAborted(options.signal);
    if (env().MEMORY_PROJECTION_OUTBOX_ENABLED === true) {
      // Retraction is immediate at the authority/read boundary; remote deletion is
      // retryable. Never acknowledge forgetting before the tombstone is durable.
      // The projection worker removes local sidecars only after its tombstone
      // delete succeeds. A failed/late remote projection must remain retryable.
      return ids.length;
    }
    await boundedMemoryDelete(async () => {
      const store = await getStore();
      // Wait for Qdrant to confirm the delete before dropping sidecar rows.
      // A timeout/failure returns 0 and leaves metadata available for retry.
      return store.delete(collectionName(), {
        points: ids.map(midToPointId),
        wait: true,
        // The SDK applies this as a fetch AbortSignal, so a timed-out HTTP
        // request is cancelled instead of lingering for its 300s default.
        timeout: Math.max(1, Math.ceil((options.timeoutMs ?? 5_000) / 1_000)),
      });
    }, options);
    // 必须同步删词法索引。只删向量库的话索引会单向泄漏 —— 遗忘 cron 每天删一批,
    // BM25 却继续召回这些"已被遗忘"的记忆,而且回 Qdrant 取 payload 会取空、
    // 被 lexicalPath 静默滤掉,表现为"混合检索莫名其妙少了几条",极难定位。
    if (env().MEMORY_HYBRID_ENABLED) {
      try {
        const [{ getDb }, { deleteLexical }] = await Promise.all([
          import('../db/sqlite.js'),
          import('./lexical.js'),
        ]);
        deleteLexical(getDb(), ids);
      } catch (err) {
        logger.warn({ err, count: ids.length }, 'lexical delete failed — FTS index may now leak');
      }
    }
    // importance sidecar 同步删:否则 memory_meta 行随遗忘 cron 永久孤儿堆积。
    try {
      const { deleteMeta } = await import('./importance.js');
      deleteMeta(ids);
    } catch (err) {
      logger.warn({ err, count: ids.length }, 'memory_meta delete failed — sidecar rows orphaned');
    }
    return ids.length;
  } catch (err) {
    const timedOut = err instanceof MemoryDeleteTimeout;
    logger.warn({ err, count: ids.length, timedOut }, timedOut ? 'deleteMemories timed out — metadata retained' : 'deleteMemories failed (non-critical)');
    return 0;
  }
}

/** Registered in the shared heartbeat; no extra timer or independent singleton. */
export async function drainMemoryProjectionOutbox(batchSize = 10) {
  return drainMemoryProjections({
    embed: async text => {
      const embed = await getEmbedder();
      const [vector] = await embed([text]);
      if (!vector || vector.length !== VECTOR_SIZE) throw new Error('embedding_dimension_mismatch');
      return vector;
    },
    upsert: async (source, job, vector) => {
      const store = await getStore();
      const body = JSON.parse(source.body_json) as Record<string, unknown>;
      await store.upsert(job.collection, { wait: true, points: [{ id: midToPointId(job.projection_id), vector,
        payload: { mid: job.projection_id, sourceId: source.source_id, sourceVersion: source.version,
          chatId: source.chat_id, sourceChatId: source.chat_id, sourcePlatform: source.platform, sourceAccountId: source.account_id,
          messageId: source.message_id, uid: body['uid'], role: body['role'], timestamp: body['timestamp'], visibility: source.visibility } }] });
      // Removing superseded points cannot delete a newer version. A late stale
      // RPC may leave garbage, but authority-version checks make it unreadable.
      await store.delete(job.collection, { wait: true, filter: { must: [
        { key: 'sourceId', match: { value: source.source_id } }, { key: 'sourceVersion', range: { lt: source.version } },
      ] } });
      const { recordMemoryCreated } = await import('./importance.js');
      // Existing recall/protection/forget callers use the logical chat_message
      // ID, not a versioned projection ID. Keep their ref counts connected.
      recordMemoryCreated(source.legacy_id, source.chat_id, typeof body['timestamp'] === 'number' ? body['timestamp'] : 0);
    },
    remove: async (source, job) => {
      const store = await getStore();
      await store.delete(job.collection, { wait: true, filter: { must: [{ key: 'sourceId', match: { value: source.source_id } }] } });
      await store.delete(job.collection, { wait: true, points: [midToPointId(source.legacy_id)] });
    },
  }, batchSize);
}

export async function isMemoryAvailable(): Promise<boolean> {
  try {
    await client().getCollections();
    return true;
  } catch {
    return false;
  }
}
