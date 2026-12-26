import { Hono, type Context } from 'hono';
import type { Bot } from 'grammy';
import type { Redis } from 'ioredis';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { logger } from '../shared/logger.js';
import { pluginBundleSchema, marketIndexSchema, MAX_PLUGIN_PACKAGE_BYTES } from './schema.js';
import { PluginMarketplaceStore, type MarketplaceSubmission, type MarketplaceSubmissionStatus } from './marketplace-store.js';
import { reviewPluginWithAi } from './marketplace-ai-review.js';

const ADMIN_COOKIE = 'nyat_market_admin';
const ADMIN_COOKIE_MAX_AGE_SEC = 8 * 60 * 60;
const MAX_MULTIPART_BYTES = MAX_PLUGIN_PACKAGE_BYTES + 512 * 1024;
const MAX_JSON_BODY_BYTES = 16 * 1024;

export interface PluginMarketplaceApiConfig {
  enabled: boolean;
  adminToken: string;
  submitRatePerHour: number;
  publicOrigin?: string;
  privateMode?: boolean;
}

export interface PluginMarketplaceApiDeps {
  store: PluginMarketplaceStore;
  redis: Redis;
  bot: Bot;
  config: PluginMarketplaceApiConfig;
  review?: typeof reviewPluginWithAi;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function signAdminCookie(token: string, expiresAt: number): string {
  const payload = Buffer.from(String(expiresAt)).toString('base64url');
  const signature = createHmac('sha256', token).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyAdminCookie(token: string, cookie: string | undefined, now = Date.now()): boolean {
  if (!cookie) return false;
  const [payload, signature] = cookie.split('.');
  if (!payload || !signature) return false;
  const expected = createHmac('sha256', token).update(payload).digest('base64url');
  if (!safeEqual(signature, expected)) return false;
  const expiresAt = Number(Buffer.from(payload, 'base64url').toString('utf8'));
  return Number.isSafeInteger(expiresAt) && expiresAt > now;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const body = request.body;
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function parseJsonObject(bytes: Uint8Array, contentType: string | undefined):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: 400 | 415; error: string } {
  if (!contentType || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return { ok: false, status: 415, error: 'invalid_content_type' };
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, status: 400, error: 'invalid_json' };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

async function incrementRateLimit(redis: Redis, key: string, windowSec: number): Promise<number> {
  const script = `
    local n = redis.call('INCR', KEYS[1])
    local ttl = redis.call('TTL', KEYS[1])
    if ttl == -1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
    return n
  `;
  return Number(await redis.eval(script, 1, key, windowSec));
}

function expectedPublicOrigin(requestUrl: string, configured?: string): string {
  return configured ? new URL(configured).origin : new URL(requestUrl).origin;
}

function publicPlugin(submission: MarketplaceSubmission) {
  return {
    id: submission.pluginId,
    name: submission.name,
    version: submission.version,
    description: submission.description,
    author: submission.author,
    kinds: submission.kinds,
    permissions: submission.kinds,
    requiredEnv: submission.requiredEnv,
    toolCount: submission.toolCount,
    source: submission.source,
    reviewedAt: submission.reviewedAt,
    aiSummary: submission.aiReview?.summary ?? null,
    packageSha256: submission.packageSha256,
    sizeBytes: submission.packageSize,
  };
}

function publicSubmission(submission: MarketplaceSubmission) {
  return {
    id: submission.id,
    pluginId: submission.pluginId,
    version: submission.version,
    status: submission.status,
    aiDecision: submission.aiReview?.decision ?? null,
    aiSummary: submission.aiReview?.summary ?? null,
    ownerNote: submission.ownerNote,
  };
}

function adminSubmission(submission: MarketplaceSubmission) {
  return {
    ...publicSubmission(submission),
    name: submission.name,
    description: submission.description,
    author: submission.author,
    kinds: submission.kinds,
    requiredEnv: submission.requiredEnv,
    source: submission.source,
    createdAt: submission.createdAt,
    packageJson: submission.packageJson,
    packageSha256: submission.packageSha256,
    packageSize: submission.packageSize,
    deterministicIssues: submission.deterministicIssues,
    aiReview: submission.aiReview,
    submitter: submission.submitter,
  };
}

function errorStatus(error: unknown): { status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503; error: string } {
  const message = error instanceof Error ? error.message : 'plugin_marketplace_error';
  if (message === 'plugin_submission_not_found') return { status: 404, error: message };
  if (message === 'plugin_ai_review_required' || message === 'plugin_submission_not_reviewing'
    || message === 'plugin_submission_not_retryable' || message === 'plugin_submission_already_approved'
    || message === 'plugin_version_regression') {
    return { status: 409, error: message };
  }
  return { status: 400, error: message };
}

export function createPluginMarketplaceApi(deps: PluginMarketplaceApiDeps): Hono {
  const api = new Hono().basePath('/market/api');
  const review = deps.review ?? reviewPluginWithAi;
  const inFlightReviews = new Set<string>();
  const reviewRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  api.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (!deps.config.enabled) return c.json({ ok: false, error: 'plugin_marketplace_disabled' }, 404);
    if (deps.config.privateMode !== false && !c.req.path.endsWith('/admin/login')) {
      if (!deps.config.adminToken || !verifyAdminCookie(deps.config.adminToken, readCookie(c.req.header('cookie'), ADMIN_COOKIE))) {
        return c.json({ ok: false, error: 'unauthorized' }, 401);
      }
      if (c.req.method !== 'GET') {
        const origin = c.req.header('origin');
        if (!origin) return c.json({ ok: false, error: 'csrf_blocked' }, 403);
        try {
          if (new URL(origin).origin !== new URL(expectedPublicOrigin(c.req.url, deps.config.publicOrigin)).origin) {
            return c.json({ ok: false, error: 'csrf_blocked' }, 403);
          }
        } catch { return c.json({ ok: false, error: 'csrf_blocked' }, 403); }
      }
    }
    await next();
  });

  const REVIEW_LEASE_MS = 60_000;
  const REVIEW_TIMEOUT_MS = 45_000;
  const REVIEW_LEASE_RETRIES = 4;

  function scheduleLeaseRetry(submissionId: string, attempt: number, contentionAttempt: number): void {
    if (attempt >= REVIEW_LEASE_RETRIES || reviewRetryTimers.has(submissionId)) return;
    const retry = setTimeout(() => {
      reviewRetryTimers.delete(submissionId);
      void scheduleAiReview(submissionId, attempt + 1, contentionAttempt);
    }, 500 * (2 ** attempt));
    retry.unref();
    reviewRetryTimers.set(submissionId, retry);
  }

  function scheduleContentionRetry(submissionId: string, attempt: number, contentionAttempt: number): void {
    if (reviewRetryTimers.has(submissionId)) return;
    const retry = setTimeout(() => {
      reviewRetryTimers.delete(submissionId);
      void scheduleAiReview(submissionId, attempt, contentionAttempt + 1);
    }, REVIEW_LEASE_MS + 1000);
    retry.unref();
    reviewRetryTimers.set(submissionId, retry);
  }

  async function failReviewIfLeaseAbsent(submissionId: string, leaseKey: string): Promise<boolean> {
    let lease: string | null;
    try {
      lease = await deps.redis.get(leaseKey);
    } catch {
      return false;
    }
    if (lease) return false;
    try {
      deps.store.markReviewFailed(submissionId, 'AI 审核暂不可用');
    } catch { /* already transitioned by another worker */ }
    return true;
  }

  async function scheduleAiReview(submissionId: string, attempt = 0, contentionAttempt = 0): Promise<boolean> {
    if (inFlightReviews.has(submissionId)) return true;
    const leaseKey = `xxb:plugin_market:review:${submissionId}`;
    const token = randomUUID();
    let acquired: string | null;
    try {
      acquired = await deps.redis.set(leaseKey, token, 'EX', REVIEW_LEASE_MS / 1000, 'NX');
    } catch (error) {
      logger.warn({ err: error, submissionId }, 'Plugin marketplace review lease unavailable');
      if (attempt + 1 >= REVIEW_LEASE_RETRIES) {
        const failed = await failReviewIfLeaseAbsent(submissionId, leaseKey);
        if (!failed) scheduleContentionRetry(submissionId, attempt, contentionAttempt);
      } else {
        scheduleLeaseRetry(submissionId, attempt, contentionAttempt);
      }
      return false;
    }
    if (!acquired) {
      scheduleContentionRetry(submissionId, attempt, contentionAttempt);
      return true;
    }
    const retry = reviewRetryTimers.get(submissionId);
    if (retry) clearTimeout(retry);
    reviewRetryTimers.delete(submissionId);
    inFlightReviews.add(submissionId);
    void (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const submission = deps.store.getSubmission(submissionId);
        if (!submission || submission.status !== 'reviewing') return;
        const bundle = pluginBundleSchema.parse(JSON.parse(submission.packageJson));
        const result = await Promise.race([
          review(bundle),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('plugin_ai_review_timeout')), REVIEW_TIMEOUT_MS);
            timeout.unref();
          }),
        ]);
        deps.store.updateAiReview(submissionId, result);
      } catch (error) {
        logger.warn({ err: error, submissionId }, 'Plugin marketplace AI review failed');
        try { deps.store.markReviewFailed(submissionId, 'AI 审核暂不可用'); } catch { /* already transitioned */ }
      } finally {
        if (timeout) clearTimeout(timeout);
        inFlightReviews.delete(submissionId);
        try {
          await deps.redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, leaseKey, token);
        } catch (error) {
          logger.warn({ err: error, submissionId }, 'Plugin marketplace review lease release failed');
        }
      }
    })();
    return true;
  }

  async function recoverReviewingSubmissions(): Promise<void> {
    let cursor: string | undefined;
    while (true) {
      const page = deps.store.listSubmissionsPage('reviewing', 100, cursor);
      for (const submission of page.submissions) void scheduleAiReview(submission.id);
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  void recoverReviewingSubmissions().catch((error) => {
    logger.warn({ err: error }, 'Plugin marketplace review recovery failed');
    const retry = setTimeout(() => { void recoverReviewingSubmissions().catch((retryError) => {
      logger.warn({ err: retryError }, 'Plugin marketplace review recovery retry failed');
    }); }, 5000);
    retry.unref();
  });

  api.get('/plugins', (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase().slice(0, 100);
    const kind = c.req.query('kind') ?? 'all';
    const requestedLimit = Number(c.req.query('limit') ?? 24);
    const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(Math.trunc(requestedLimit), 50)) : 24;
    const cursor = c.req.query('cursor');
    if (cursor !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(cursor)) {
      return c.json({ ok: false, error: 'invalid_cursor' }, 400);
    }
    const page = deps.store.listApprovedPage({ q, kind, cursor, limit });
    const plugins = page.submissions.map(publicPlugin);
    c.header('Cache-Control', 'public, max-age=30');
    return c.json({ ok: true, plugins, nextCursor: page.nextCursor });
  });

  api.get('/plugins/:id', (c) => {
    const submission = deps.store.getApproved(c.req.param('id'));
    if (!submission) return c.json({ ok: false, error: 'plugin_not_found' }, 404);
    c.header('Cache-Control', 'public, max-age=30');
    return c.json({ ok: true, plugin: publicPlugin(submission) });
  });

  api.get('/index.json', (c) => {
    const index = marketIndexSchema.parse({
      schemaVersion: 1,
      plugins: deps.store.listApproved().slice(0, 500).map((entry) => ({
        id: entry.pluginId,
        name: entry.name,
        version: entry.version,
        description: entry.description,
        author: entry.author ?? undefined,
        kinds: entry.kinds,
        permissions: entry.kinds,
        packageUrl: `./packages/${entry.pluginId}/${entry.version}.json`,
        sha256: entry.packageSha256,
        sizeBytes: entry.packageSize,
      })),
    });
    c.header('Cache-Control', 'public, max-age=30');
    return c.json(index);
  });

  api.get('/packages/:id/:version', (c) => {
    const id = c.req.param('id');
    const version = c.req.param('version').replace(/\.json$/, '');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !/^[0-9A-Za-z.+-]+$/.test(version)) {
      return c.json({ ok: false, error: 'invalid_package' }, 400);
    }
    const submission = deps.store.getApprovedPackage(id, version);
    if (!submission) return c.json({ ok: false, error: 'plugin_not_found' }, 404);
    c.header('Cache-Control', 'public, max-age=300');
    c.header('ETag', `"${submission.packageSha256}"`);
    return c.body(submission.packageJson, 200, { 'Content-Type': 'application/json; charset=utf-8' });
  });

  api.get('/install/:id', (c) => {
    const submission = deps.store.getApproved(c.req.param('id'));
    if (!submission) return c.json({ ok: false, error: 'plugin_not_found' }, 404);
    const prompt = `安装 mod ${submission.pluginId}`;
    const username = deps.bot.botInfo?.username;
    const telegramUrl = username ? `https://t.me/${username}?text=${encodeURIComponent(prompt)}` : null;
    return c.json({ ok: true, prompt, telegramUrl, qqPrompt: prompt });
  });

  const submitMod = async (c: Context) => {
    const ip = (c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
      || c.req.header('x-real-ip') || 'unknown').slice(0, 128);
    const bucket = Math.floor(Date.now() / 3_600_000);
    const rateKey = `xxb:plugin_market:submit:${bucket}:${createHash('sha256').update(ip).digest('hex')}`;
    let count: number;
    try {
      count = await incrementRateLimit(deps.redis, rateKey, 3600);
    } catch (error) {
      logger.warn({ err: error }, 'Plugin marketplace rate limiter unavailable');
      return c.json({ ok: false, error: 'plugin_marketplace_rate_limit_unavailable' }, 503);
    }
    if (count > deps.config.submitRatePerHour) {
      return c.json({ ok: false, error: 'plugin_marketplace_rate_limited' }, 429);
    }

    const bytes = await readLimitedBody(c.req.raw, MAX_MULTIPART_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'plugin_package_too_large' }, 413);
    let form: FormData;
    try {
      form = await new Response(bytes, { headers: { 'content-type': c.req.header('content-type') ?? '' } }).formData();
    } catch {
      return c.json({ ok: false, error: 'invalid_multipart' }, 400);
    }
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ ok: false, error: 'plugin_file_required' }, 400);
    if (file.size > MAX_PLUGIN_PACKAGE_BYTES) return c.json({ ok: false, error: 'plugin_package_too_large' }, 413);
    let raw: string;
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      return c.json({ ok: false, error: 'invalid_plugin_encoding' }, 400);
    }
    if (Buffer.byteLength(raw) > MAX_PLUGIN_PACKAGE_BYTES) return c.json({ ok: false, error: 'plugin_package_too_large' }, 413);
    let json: unknown;
    try { json = JSON.parse(raw); } catch { return c.json({ ok: false, error: 'invalid_plugin_json' }, 400); }
    const parsed = pluginBundleSchema.safeParse(json);
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_plugin_package', issues: parsed.error.issues.slice(0, 8) }, 400);
    const submitter = String(form.get('submitter') ?? '').trim().slice(0, 80) || null;
    const submission = deps.store.submit({
      bundle: parsed.data,
      raw,
      sha256: createHash('sha256').update(raw).digest('hex'),
      sizeBytes: Buffer.byteLength(raw),
      submitter: submitter ?? undefined,
      submitterIpHash: createHash('sha256').update(ip).digest('hex'),
    });
    if (submission.status === 'reviewing') {
      const scheduled = await scheduleAiReview(submission.id);
      if (!scheduled) {
        return c.json({
          ok: false,
          submissionId: submission.id,
          status: submission.status,
          error: 'plugin_marketplace_review_unavailable',
        }, 503);
      }
    }
    return c.json({ ok: true, submissionId: submission.id, status: submission.status }, 202);
  };
  if (deps.config.privateMode !== false) api.post('/admin/import', submitMod);
  else api.post('/submissions', submitMod);

  api.get('/submissions/:id', (c) => {
    const submission = deps.store.getSubmissionSummary(c.req.param('id'));
    if (!submission) return c.json({ ok: false, error: 'plugin_submission_not_found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, submission: publicSubmission(submission) });
  });

  api.post('/admin/login', async (c) => {
    if (!deps.config.adminToken) return c.json({ ok: false, error: 'plugin_marketplace_admin_unconfigured' }, 503);
    const ip = (c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
      || c.req.header('x-real-ip') || 'unknown').slice(0, 128);
    const bucket = Math.floor(Date.now() / 3_600_000);
    const loginKey = `xxb:plugin_market:login:${bucket}:${createHash('sha256').update(ip).digest('hex')}`;
    try {
      const attempts = await incrementRateLimit(deps.redis, loginKey, 3600);
      if (attempts > 10) return c.json({ ok: false, error: 'plugin_marketplace_rate_limited' }, 429);
    } catch (error) {
      logger.warn({ err: error }, 'Plugin marketplace login limiter unavailable');
      return c.json({ ok: false, error: 'plugin_marketplace_rate_limit_unavailable' }, 503);
    }
    const bytes = await readLimitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'request_too_large' }, 413);
    const parsed = parseJsonObject(bytes, c.req.header('content-type'));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.status);
    if (typeof parsed.value.token !== 'string' || !safeEqual(parsed.value.token, deps.config.adminToken)) {
      return c.json({ ok: false, error: 'unauthorized' }, 401);
    }
    const expiresAt = Date.now() + ADMIN_COOKIE_MAX_AGE_SEC * 1000;
    const secure = new URL(expectedPublicOrigin(c.req.url, deps.config.publicOrigin)).protocol === 'https:';
    c.header('Set-Cookie', `${ADMIN_COOKIE}=${signAdminCookie(deps.config.adminToken, expiresAt)}; HttpOnly; SameSite=Strict; Path=/market/api/admin; Max-Age=${ADMIN_COOKIE_MAX_AGE_SEC}${secure ? '; Secure' : ''}`);
    return c.json({ ok: true });
  });

  api.use('/admin/*', async (c, next) => {
    if (!deps.config.adminToken || !verifyAdminCookie(deps.config.adminToken, readCookie(c.req.header('cookie'), ADMIN_COOKIE))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401);
    }
    if (c.req.method !== 'GET') {
      const origin = c.req.header('origin');
      if (!origin) return c.json({ ok: false, error: 'csrf_blocked' }, 403);
      try {
        if (new URL(origin).origin !== expectedPublicOrigin(c.req.url, deps.config.publicOrigin)) {
          return c.json({ ok: false, error: 'csrf_blocked' }, 403);
        }
      } catch { return c.json({ ok: false, error: 'csrf_blocked' }, 403); }
    }
    await next();
  });

  api.post('/admin/logout', async (c) => {
    const bytes = await readLimitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'request_too_large' }, 413);
    const parsed = parseJsonObject(bytes, c.req.header('content-type'));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.status);
    c.header('Set-Cookie', `${ADMIN_COOKIE}=; HttpOnly; SameSite=Strict; Path=/market/api/admin; Max-Age=0`);
    return c.json({ ok: true });
  });

  api.get('/admin/submissions', (c) => {
    const status = c.req.query('status') ?? 'pending_owner';
    const allowed: Array<MarketplaceSubmissionStatus | 'all'> = ['all', 'reviewing', 'pending_owner', 'approved', 'rejected', 'review_failed'];
    if (!allowed.includes(status as MarketplaceSubmissionStatus | 'all')) {
      return c.json({ ok: false, error: 'invalid_status' }, 400);
    }
    const limit = Math.max(1, Math.min(Number(c.req.query('limit') ?? 50) || 50, 100));
    let page: ReturnType<PluginMarketplaceStore['listSubmissionsPage']>;
    try {
      page = deps.store.listSubmissionsPage(status as MarketplaceSubmissionStatus | 'all', limit, c.req.query('cursor'));
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid_cursor') return c.json({ ok: false, error: 'invalid_cursor' }, 400);
      throw error;
    }
    const submissions = page.submissions.map(adminSubmission);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, submissions, nextCursor: page.nextCursor });
  });

  api.get('/admin/submissions/:id', (c) => {
    const submission = deps.store.getSubmission(c.req.param('id'));
    if (!submission) return c.json({ ok: false, error: 'plugin_submission_not_found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, submission: adminSubmission(submission) });
  });

  api.post('/admin/submissions/:id/approve', async (c) => {
    const bytes = await readLimitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'request_too_large' }, 413);
    const parsed = parseJsonObject(bytes, c.req.header('content-type'));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.status);
    try {
      const submission = deps.store.approve(c.req.param('id'), typeof parsed.value.note === 'string' ? parsed.value.note : '');
      return c.json({ ok: true, submission: publicSubmission(submission) });
    } catch (error) {
      const result = errorStatus(error);
      return c.json({ ok: false, error: result.error }, result.status);
    }
  });

  api.post('/admin/submissions/:id/reject', async (c) => {
    const bytes = await readLimitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'request_too_large' }, 413);
    const parsed = parseJsonObject(bytes, c.req.header('content-type'));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.status);
    if (typeof parsed.value.note !== 'string' || !parsed.value.note.trim()) return c.json({ ok: false, error: 'review_note_required' }, 400);
    try {
      const submission = deps.store.reject(c.req.param('id'), parsed.value.note.trim());
      return c.json({ ok: true, submission: publicSubmission(submission) });
    } catch (error) {
      const result = errorStatus(error);
      return c.json({ ok: false, error: result.error }, result.status);
    }
  });

  api.post('/admin/submissions/:id/retry-ai', async (c) => {
    const bytes = await readLimitedBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!bytes) return c.json({ ok: false, error: 'request_too_large' }, 413);
    const parsed = parseJsonObject(bytes, c.req.header('content-type'));
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, parsed.status);
    try {
      const submission = deps.store.retryAiReview(c.req.param('id'));
      const scheduled = await scheduleAiReview(submission.id);
      if (!scheduled) return c.json({ ok: false, error: 'plugin_marketplace_review_unavailable' }, 503);
      return c.json({ ok: true, status: submission.status });
    } catch (error) {
      const result = errorStatus(error);
      return c.json({ ok: false, error: result.error }, result.status);
    }
  });

  return api;
}
