import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function loadMarket(fetchImpl: typeof fetch) {
  const context = {
    window: {},
    Headers,
    AbortController,
    FormData,
    File,
    Blob,
    URL,
    Response,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(readFileSync(resolve(process.cwd(), 'web/market/shared.js'), 'utf8'), context);
  return (context.window as { Market: Record<string, (...args: unknown[]) => unknown> }).Market;
}

describe('private mod marketplace frontend', () => {
  it('uses the admin import route and removes public GitHub submission guidance', () => {
    const submit = readFileSync(resolve(process.cwd(), 'web/market/submit.js'), 'utf8');
    const html = readFileSync(resolve(process.cwd(), 'web/market/submit.html'), 'utf8');
    const catalog = readFileSync(resolve(process.cwd(), 'web/market/index.html'), 'utf8');
    expect(submit).toContain('/admin/import');
    expect(html).toContain('导入 Mod');
    expect(html).not.toContain('公开查询');
    expect(catalog).not.toContain('github.com');
    expect(catalog).not.toContain('社区提交');
  });
});

describe('marketplace frontend API errors', () => {
  it('preserves a 503 submission receipt and renders Chinese guidance', async () => {
    const payload = {
      ok: false,
      submissionId: 'submission-123',
      status: 'reviewing',
      error: 'plugin_marketplace_review_unavailable',
    };
    const market = loadMarket(vi.fn(async () => new Response(JSON.stringify(payload), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch);
    const error = await market.postForm('/admin/import', new FormData()).catch((value: unknown) => value) as {
      status: number;
      payload: typeof payload;
    };
    expect(error.status).toBe(503);
    expect(error.payload.submissionId).toBe('submission-123');
    expect((market.errorMessage as (value: unknown) => string)(error)).toContain('导入已保存');
  });
});
