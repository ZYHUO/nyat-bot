import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { validateProvider } = await import('../../../src/admin/runtime-config.js');

describe('runtime provider validation', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('validates stream-only OpenAI-compatible providers with stream=true', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    const result = await validateProvider({
      endpoint: 'https://custom.example/v1', model: 'gpt-5.4', api_key: 'openai-key', stream: true,
    });
    expect(result.ok).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://custom.example/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer openai-key' },
      }),
    );
    const request = vi.mocked(globalThis.fetch).mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: 'gpt-5.4', stream: true, max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    });
  });

  it('validates Claude-format providers against /messages', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    const result = await validateProvider({
      endpoint: 'https://claude.example/v1', model: 'claude-sonnet-4-5', api_key: 'claude-key', api_format: 'claude',
    });
    expect(result.ok).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://claude.example/v1/messages',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'x-api-key': 'claude-key', 'anthropic-version': '2023-06-01',
        },
      }),
    );
    const request = vi.mocked(globalThis.fetch).mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      model: 'claude-sonnet-4-5', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }],
    });
  });
});
