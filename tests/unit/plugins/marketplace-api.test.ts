import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createPluginMarketplaceApi } from '../../../src/plugins/marketplace-api.js';
import { PluginMarketplaceStore } from '../../../src/plugins/marketplace-store.js';
import { pluginBundleSchema } from '../../../src/plugins/schema.js';

function bundle(id = 'api-market-test', version = '1.0.0') {
  return pluginBundleSchema.parse({
    schemaVersion: 1,
    manifest: {
      schemaVersion: 1,
      id,
      name: 'API Market Test',
      version,
      description: 'A benign data-only plugin for API tests.',
      author: 'Tests',
      permissions: ['skill'],
      skills: [{
        name: 'API_MARKET_TEST',
        description: 'Return a fixed JSON response.',
        parameters: {},
        trusted: false,
        execute: { type: 'http', method: 'GET', url: 'https://example.com/data.json' },
      }],
      mcpServers: [],
    },
  });
}

function setup() {
  const db = new Database(':memory:');
  db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
  db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
  const store = new PluginMarketplaceStore(db);
  const redis = {
    incr: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    eval: vi.fn(async () => 1),
    set: vi.fn(async () => 'OK'),
    get: vi.fn(async () => null),
  };
  const review = vi.fn(async () => ({
    decision: 'approve' as const,
    risk: 'low' as const,
    reasons: ['Benign.'],
    summary: 'Safe.',
    reviewedAt: Date.now(),
  }));
  const app = createPluginMarketplaceApi({
    store,
    redis: redis as never,
    bot: { botInfo: { username: 'NyatTestBot' } } as never,
    config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false },
    review,
  });
  return { db, store, redis, review, app };
}

function approve(store: PluginMarketplaceStore, id = 'api-market-test', version = '1.0.0') {
  const value = bundle(id, version);
  const raw = JSON.stringify(value);
  const submission = store.submit({
    bundle: value,
    raw,
    sha256: createHash('sha256').update(raw).digest('hex'),
    sizeBytes: Buffer.byteLength(raw),
  });
  store.updateAiReview(submission.id, {
    decision: 'approve', risk: 'low', reasons: ['Benign.'], summary: 'Safe.', reviewedAt: Date.now(),
  });
  return store.approve(submission.id, 'ok');
}

describe('createPluginMarketplaceApi', () => {
  it('exposes only approved plugins and generates an install prompt deep link', async () => {
    const { db, store, app } = setup();
    approve(store);
    const pendingBundle = bundle('pending-plugin');
    const pendingRaw = JSON.stringify(pendingBundle);
    store.submit({
      bundle: pendingBundle,
      raw: pendingRaw,
      sha256: createHash('sha256').update(pendingRaw).digest('hex'),
      sizeBytes: Buffer.byteLength(pendingRaw),
    });

    const list = await app.request('http://localhost/market/api/plugins');
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.plugins.map((entry: { id: string }) => entry.id)).toEqual(['api-market-test']);

    const install = await app.request('http://localhost/market/api/install/api-market-test');
    const installBody = await install.json();
    expect(installBody.prompt).toBe('安装 mod api-market-test');
    expect(installBody.telegramUrl).toContain('https://t.me/NyatTestBot?text=');
    expect(decodeURIComponent(installBody.telegramUrl)).toContain('安装 mod api-market-test');

    const index = await app.request('http://localhost/market/api/index.json');
    expect(index.status).toBe(200);
    const indexBody = await index.json();
    expect(indexBody.plugins).toHaveLength(1);
    expect(indexBody.plugins[0].packageUrl).toBe('./packages/api-market-test/1.0.0.json');

    const pkg = await app.request('http://localhost/market/api/packages/api-market-test/1.0.0.json');
    expect(pkg.status).toBe(200);
    expect((await pkg.json()).manifest.id).toBe('api-market-test');
    const hidden = await app.request('http://localhost/market/api/packages/pending-plugin/1.0.0.json');
    expect(hidden.status).toBe(404);
    db.close();
  });

  it('paginates the public catalog without repeating the first page', async () => {
    const { db, store, app } = setup();
    for (let index = 0; index < 30; index += 1) approve(store, `public-${index}`, '1.0.0');
    const first = await app.request('http://localhost/market/api/plugins?limit=24');
    const firstBody = await first.json();
    expect(firstBody.plugins).toHaveLength(24);
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    db.prepare("UPDATE plugin_market_submissions SET name = 'ZZZZ Mutable' WHERE plugin_id = ?")
      .run(firstBody.plugins[0].id);
    const second = await app.request('http://localhost/market/api/plugins?limit=24&cursor=' + encodeURIComponent(firstBody.nextCursor));
    const secondBody = await second.json();
    expect(secondBody.plugins).toHaveLength(6);
    expect(secondBody.nextCursor).toBeNull();
    const allIds = firstBody.plugins.concat(secondBody.plugins).map((entry: { id: string }) => entry.id);
    expect(new Set(allIds).size).toBe(30);
    expect(secondBody.plugins.some((entry: { id: string }) => firstBody.plugins.some((first: { id: string }) => first.id === entry.id))).toBe(false);
    const fractional = await app.request('http://localhost/market/api/plugins?limit=2.5');
    const fractionalBody = await fractional.json();
    expect(fractionalBody.plugins).toHaveLength(2);
    expect(fractionalBody.nextCursor).toEqual(expect.any(String));
    const fractionalNext = await app.request('http://localhost/market/api/plugins?limit=2.5&cursor=' + encodeURIComponent(fractionalBody.nextCursor));
    expect(fractionalNext.status).toBe(200);
    const invalid = await app.request('http://localhost/market/api/plugins?cursor=Infinity');
    expect(invalid.status).toBe(400);
    db.close();
  });

  it('accepts a valid public submission and runs AI review before owner approval', async () => {
    const { db, store, app, review } = setup();
    const raw = JSON.stringify(bundle('uploaded-plugin'));
    const form = new FormData();
    form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
    form.set('submitter', 'community-user');
    const response = await app.request('http://localhost/market/api/submissions', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: form,
    });
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body.status).toBe('reviewing');
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(store.getSubmission(body.submissionId)?.status).toBe('pending_owner'));
    expect(store.listApproved()).toEqual([]);
    db.close();
  });

  it('rejects malformed UTF-8 instead of silently replacing uploaded bytes', async () => {
    const { db, app } = setup();
    const raw = Buffer.from(JSON.stringify(bundle('utf8-plugin')), 'utf8');
    const offset = raw.indexOf(Buffer.from('API Market Test'));
    raw[offset] = 0xff;
    const form = new FormData();
    form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
    const response = await app.request('http://localhost/market/api/submissions', {
      method: 'POST', headers: { 'x-forwarded-for': '203.0.113.41' }, body: form,
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('invalid_plugin_encoding');
    db.close();
  });

  it('returns a retryable receipt instead of 202 when submission review cannot be scheduled', async () => {
    vi.useFakeTimers();
    try {
      const { db, store, redis, app, review } = setup();
      redis.set.mockRejectedValueOnce(new Error('redis down'));
      const raw = JSON.stringify(bundle('lease-submit'));
      const form = new FormData();
      form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
      const response = await app.request('http://localhost/market/api/submissions', {
        method: 'POST', headers: { 'x-forwarded-for': '203.0.113.40' }, body: form,
      });
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body.submissionId).toEqual(expect.any(String));
      expect(body.status).toBe('reviewing');
      expect(store.getSubmission(body.submissionId)?.status).toBe('reviewing');
      expect(review).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(store.getSubmission(body.submissionId)?.status).toBe('pending_owner'));
      expect(review).toHaveBeenCalledTimes(1);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries startup review recovery after a transient lease outage', async () => {
    vi.useFakeTimers();
    try {
      const db = new Database(':memory:');
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
      const store = new PluginMarketplaceStore(db);
      const value = bundle('recovery-plugin');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      const redis = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn().mockRejectedValueOnce(new Error('redis down')).mockResolvedValue('OK'), get: vi.fn(async () => null) };
      const review = vi.fn(async () => ({ decision: 'approve' as const, risk: 'low' as const, reasons: [], summary: 'Safe.', reviewedAt: Date.now() }));
      createPluginMarketplaceApi({
        store, redis: redis as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(store.getSubmission(submission.id)?.status).toBe('pending_owner'));
      expect(review).toHaveBeenCalledTimes(1);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries persistent lease contention after the lease window without failing a live holder', async () => {
    vi.useFakeTimers();
    try {
      const { db, store, redis, app, review } = setup();
      redis.set.mockResolvedValueOnce(null as unknown as string).mockResolvedValue('OK');
      const raw = JSON.stringify(bundle('contention-plugin'));
      const form = new FormData();
      form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
      const response = await app.request('http://localhost/market/api/submissions', {
        method: 'POST', headers: { 'x-forwarded-for': '203.0.113.42' }, body: form,
      });
      expect(response.status).toBe(202);
      const body = await response.json();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(store.getSubmission(body.submissionId)?.status).toBe('pending_owner');
      expect(review).toHaveBeenCalledTimes(1);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps retrying persistent startup contention instead of stranding the submission', async () => {
    vi.useFakeTimers();
    try {
      const db = new Database(':memory:');
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
      const store = new PluginMarketplaceStore(db);
      const value = bundle('recovery-contention');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      const redis = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => null as unknown as string), get: vi.fn(async () => null) };
      const review = vi.fn();
      createPluginMarketplaceApi({
        store, redis: redis as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review,
      });
      await vi.advanceTimersByTimeAsync(183_000);
      expect(store.getSubmission(submission.id)?.status).toBe('reviewing');
      expect(redis.set).toHaveBeenCalledTimes(4);
      expect(review).not.toHaveBeenCalled();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exhausts mixed lease exceptions and contention for public submissions', async () => {
    vi.useFakeTimers();
    try {
      const { db, store, redis, app, review } = setup();
      let calls = 0;
      redis.set.mockImplementation(async () => {
        calls += 1;
        if (calls % 2 === 1) throw new Error('redis down');
        return null as unknown as string;
      });
      const raw = JSON.stringify(bundle('mixed-lease-plugin'));
      const form = new FormData();
      form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
      const response = await app.request('http://localhost/market/api/submissions', {
        method: 'POST', headers: { 'x-forwarded-for': '203.0.113.43' }, body: form,
      });
      expect(response.status).toBe(503);
      const body = await response.json();
      await vi.advanceTimersByTimeAsync(200_000);
      expect(store.getSubmission(body.submissionId)?.status).toBe('review_failed');
      expect(calls).toBe(7);
      expect(review).not.toHaveBeenCalled();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('exhausts mixed lease exceptions and contention during startup recovery', async () => {
    vi.useFakeTimers();
    try {
      const db = new Database(':memory:');
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
      const store = new PluginMarketplaceStore(db);
      const value = bundle('mixed-recovery');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      let calls = 0;
      const redis = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => {
        calls += 1;
        if (calls % 2 === 1) throw new Error('redis down');
        return null as unknown as string;
      }), get: vi.fn(async () => null) };
      const review = vi.fn();
      createPluginMarketplaceApi({
        store, redis: redis as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review,
      });
      await vi.advanceTimersByTimeAsync(200_000);
      expect(store.getSubmission(submission.id)?.status).toBe('review_failed');
      expect(calls).toBe(7);
      expect(review).not.toHaveBeenCalled();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail a submission when another worker completes during contention wait', async () => {
    vi.useFakeTimers();
    try {
      const db = new Database(':memory:');
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
      const store = new PluginMarketplaceStore(db);
      const value = bundle('two-worker-plugin');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      const redisA = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => null as unknown as string), get: vi.fn(async () => null) };
      createPluginMarketplaceApi({
        store, redis: redisA as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review: vi.fn(),
      });
      const redisB = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => 'OK'), get: vi.fn(async () => null) };
      const reviewB = vi.fn(async () => ({ decision: 'approve' as const, risk: 'low' as const, reasons: [], summary: 'Safe.', reviewedAt: Date.now() }));
      createPluginMarketplaceApi({
        store, redis: redisB as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review: reviewB,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSubmission(submission.id)?.status).toBe('pending_owner');
      await vi.advanceTimersByTimeAsync(61_000);
      expect(store.getSubmission(submission.id)?.status).toBe('pending_owner');
      expect(store.getSubmission(submission.id)?.aiReview?.decision).toBe('approve');
      expect(reviewB).toHaveBeenCalledTimes(1);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fail an active reviewer when another worker exhausts Redis exceptions', async () => {
    vi.useFakeTimers();
    try {
      const db = new Database(':memory:');
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
      db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
      const store = new PluginMarketplaceStore(db);
      const value = bundle('active-exception-race');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      const redisA = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => { throw new Error('redis down'); }), get: vi.fn(async () => 'B-lease') };
      createPluginMarketplaceApi({
        store, redis: redisA as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review: vi.fn(),
      });
      let finishReview!: (value: { decision: 'approve'; risk: 'low'; reasons: string[]; summary: string; reviewedAt: number }) => void;
      const pendingReview = new Promise<{ decision: 'approve'; risk: 'low'; reasons: string[]; summary: string; reviewedAt: number }>(resolve => { finishReview = resolve; });
      const redisB = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), eval: vi.fn(async () => 1), set: vi.fn(async () => 'OK'), get: vi.fn(async () => null) };
      const reviewB = vi.fn(() => pendingReview);
      createPluginMarketplaceApi({
        store, redis: redisB as never, bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false }, review: reviewB,
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(store.getSubmission(submission.id)?.status).toBe('reviewing');
      expect(redisA.set).toHaveBeenCalledTimes(4);
      expect(redisA.get).toHaveBeenCalledTimes(1);
      finishReview({ decision: 'approve', risk: 'low', reasons: [], summary: 'Safe.', reviewedAt: Date.now() });
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSubmission(submission.id)?.status).toBe('pending_owner');
      expect(store.getSubmission(submission.id)?.aiReview?.decision).toBe('approve');
      expect(reviewB).toHaveBeenCalledTimes(1);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects oversized submissions and rate-limits repeated public uploads', async () => {
    const { db, redis, app } = setup();
    redis.eval.mockResolvedValue(6);
    const form = new FormData();
    form.set('file', new File(['{}'], 'plugin.json', { type: 'application/json' }));
    const limited = await app.request('http://localhost/market/api/submissions', {
      method: 'POST', headers: { 'x-forwarded-for': '203.0.113.11' }, body: form,
    });
    expect(limited.status).toBe(429);

    redis.eval.mockResolvedValue(1);
    const large = new File([JSON.stringify(bundle()).padEnd(2 * 1024 * 1024 + 10, ' ')], 'large.json', { type: 'application/json' });
    const oversizedForm = new FormData();
    oversizedForm.set('file', large);
    const oversized = await app.request('http://localhost/market/api/submissions', {
      method: 'POST', headers: { 'x-forwarded-for': '203.0.113.12' }, body: oversizedForm,
    });
    expect(oversized.status).toBe(413);
    db.close();
  });

  it('marks AI outages review_failed and lets the owner retry without auto-publishing', async () => {
    const { db, store, app, review } = setup();
    review.mockRejectedValueOnce(new Error('model unavailable'));
    const raw = JSON.stringify(bundle('retry-plugin'));
    const form = new FormData();
    form.set('file', new File([raw], 'plugin.json', { type: 'application/json' }));
    const response = await app.request('http://localhost/market/api/submissions', {
      method: 'POST', headers: { 'x-forwarded-for': '203.0.113.20' }, body: form,
    });
    const body = await response.json();
    await vi.waitFor(() => expect(store.getSubmission(body.submissionId)?.status).toBe('review_failed'));
    expect(store.listApproved()).toEqual([]);

    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const retry = await app.request(`http://localhost/market/api/admin/submissions/${body.submissionId}/retry-ai`, {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' }, body: '{}',
    });
    expect(retry.status).toBe(200);
    await vi.waitFor(() => expect(store.getSubmission(body.submissionId)?.status).toBe('pending_owner'));
    expect(store.listApproved()).toEqual([]);
    db.close();
  });

  it('rate-limits admin login attempts', async () => {
    const { db, redis, app } = setup();
    redis.eval.mockResolvedValue(11);
    const response = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.30' },
      body: JSON.stringify({ token: 'test-admin-token' }),
    });
    expect(response.status).toBe(429);
    db.close();
  });

  it('rejects null admin JSON bodies instead of returning 500', async () => {
    const { db, app } = setup();
    const response = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null',
    });
    expect(response.status).toBe(400);
    db.close();
  });

  it('requires same-origin JSON mutations with a matching scheme and content type', async () => {
    const { db, store, app } = setup();
    const value = bundle('csrf-plugin');
    const raw = JSON.stringify(value);
    const submission = store.submit({
      bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
    });
    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

    const crossScheme = await app.request(`https://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' },
      body: JSON.stringify({ note: 'ok' }),
    });
    expect(crossScheme.status).toBe(403);

    const missingOrigin = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ note: 'ok' }),
    });
    expect(missingOrigin.status).toBe(403);

    const textPlain = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', cookie, origin: 'http://localhost' },
      body: JSON.stringify({ note: 'ok' }),
    });
    expect(textPlain.status).toBe(415);
    db.close();
  });

  it('recovers persisted reviewing submissions when the API starts', async () => {
    const { db, store, redis, review } = setup();
    const value = bundle('recover-plugin');
    const raw = JSON.stringify(value);
    const submission = store.submit({
      bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
    });
    const restarted = createPluginMarketplaceApi({
      store,
      redis: redis as never,
      bot: { botInfo: { username: 'NyatTestBot' } } as never,
      config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false },
      review,
    });
    expect(restarted).toBeDefined();
    await vi.waitFor(() => expect(store.getSubmission(submission.id)?.status).toBe('pending_owner'));
    expect(review).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('times out a hung AI review so the submission cannot remain stuck forever', async () => {
    vi.useFakeTimers();
    try {
      const { db, store, redis } = setup();
      const value = bundle('timeout-plugin');
      const raw = JSON.stringify(value);
      const submission = store.submit({
        bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
      });
      createPluginMarketplaceApi({
        store,
        redis: redis as never,
        bot: { botInfo: { username: 'NyatTestBot' } } as never,
        config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5, privateMode: false },
        review: (() => new Promise(() => {})) as never,
      });
      await vi.advanceTimersByTimeAsync(45_001);
      expect(store.getSubmission(submission.id)?.status).toBe('review_failed');
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows the owner to retry a stalled reviewing submission', async () => {
    const { db, store, app, review } = setup();
    const value = bundle('stalled-plugin');
    const raw = JSON.stringify(value);
    const submission = store.submit({
      bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
    });
    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const retry = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/retry-ai`, {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' }, body: '{}',
    });
    expect(retry.status).toBe(200);
    await vi.waitFor(() => expect(store.getSubmission(submission.id)?.status).toBe('pending_owner'));
    expect(review).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('paginates the admin queue and exposes a continuation cursor', async () => {
    const { db, store, app } = setup();
    for (const id of ['queue-1', 'queue-2', 'queue-3']) {
      const value = bundle(id);
      const raw = JSON.stringify(value);
      store.submit({ bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw) });
    }
    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const first = await app.request('http://localhost/market/api/admin/submissions?status=all&limit=2', { headers: { cookie } });
    const firstBody = await first.json();
    expect(firstBody.submissions).toHaveLength(2);
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    const second = await app.request('http://localhost/market/api/admin/submissions?status=all&limit=2&cursor=' + encodeURIComponent(firstBody.nextCursor), { headers: { cookie } });
    const secondBody = await second.json();
    expect(secondBody.submissions).toHaveLength(1);
    expect(secondBody.nextCursor).toBeNull();
    const invalid = await app.request('http://localhost/market/api/admin/submissions?status=all&cursor=Infinity', { headers: { cookie } });
    expect(invalid.status).toBe(400);
    db.close();
  });

  it('requires admin authentication, same origin, and JSON for logout', async () => {
    const { db, app } = setup();
    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const crossSite = await app.request('http://localhost/market/api/admin/logout', {
      method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}',
    });
    expect(crossSite.status).toBe(403);
    const textPlain = await app.request('http://localhost/market/api/admin/logout', {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'text/plain' }, body: '{}',
    });
    expect(textPlain.status).toBe(415);
    const ok = await app.request('http://localhost/market/api/admin/logout', {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' }, body: '{}',
    });
    expect(ok.status).toBe(200);
    db.close();
  });

  it('returns 503 when AI retry cannot acquire a lease and rejects non-JSON retries', async () => {
    const { db, store, redis, app } = setup();
    const value = bundle('lease-retry');
    const raw = JSON.stringify(value);
    const submission = store.submit({
      bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
    });
    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    redis.set.mockRejectedValueOnce(new Error('redis down'));
    const unavailable = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/retry-ai`, {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' }, body: '{}',
    });
    expect(unavailable.status).toBe(503);
    const textPlain = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/retry-ai`, {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'text/plain' }, body: '{}',
    });
    expect(textPlain.status).toBe(415);
    expect(store.getSubmission(submission.id)?.status).toBe('reviewing');
    db.close();
  });

  it('requires admin login and AI approval before an owner can publish', async () => {
    const { db, store, app } = setup();
    const value = bundle('admin-plugin');
    const raw = JSON.stringify(value);
    const submission = store.submit({
      bundle: value, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw),
    });

    const denied = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: 'ok' }),
    });
    expect(denied.status).toBe(401);

    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

    const premature = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' }, body: JSON.stringify({ note: 'ok' }),
    });
    expect(premature.status).toBe(409);

    store.updateAiReview(submission.id, {
      decision: 'approve', risk: 'low', reasons: ['Benign.'], summary: 'Safe.', reviewedAt: Date.now(),
    });
    const approved = await app.request(`http://localhost/market/api/admin/submissions/${submission.id}/approve`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost' }, body: JSON.stringify({ note: 'ok' }),
    });
    expect(approved.status).toBe(200);
    expect(store.listApproved()[0]?.pluginId).toBe('admin-plugin');
    db.close();
  });

  it('defaults to a private market and imports only through an authenticated admin route', async () => {
    const { db, store, redis, review } = setup();
    const app = createPluginMarketplaceApi({
      store,
      redis: redis as never,
      bot: { botInfo: { username: 'NyatTestBot' } } as never,
      config: { enabled: true, adminToken: 'test-admin-token', submitRatePerHour: 5 },
      review,
    });
    expect((await app.request('http://localhost/market/api/plugins')).status).toBe(401);
    expect((await app.request('http://localhost/market/api/submissions', { method: 'POST' })).status).toBe(401);

    const login = await app.request('http://localhost/market/api/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'test-admin-token' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    expect((await app.request('http://localhost/market/api/submissions', {
      method: 'POST', headers: { cookie, origin: 'http://localhost' },
    })).status).toBe(404);
    const form = new FormData();
    form.set('file', new File([JSON.stringify(bundle('private-import'))], 'private.mod.json', { type: 'application/json' }));
    const imported = await app.request('http://localhost/market/api/admin/import', {
      method: 'POST', headers: { cookie, origin: 'http://localhost' }, body: form,
    });
    expect(imported.status).toBe(202);
    const body = await imported.json();
    await vi.waitFor(() => expect(store.getSubmission(body.submissionId)?.status).toBe('pending_owner'));
    expect(review).toHaveBeenCalledTimes(1);
    expect(store.listApproved()).toEqual([]);
    db.close();
  });
});
