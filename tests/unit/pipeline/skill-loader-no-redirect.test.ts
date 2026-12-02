import { describe, expect, it, vi } from 'vitest';
import { skillEntry } from '../../../src/pipeline/tools/skill-loader.js';

const fetchUrlPinned = vi.hoisted(() => vi.fn());
vi.mock('../../../src/pipeline/tools/ssrf.js', () => ({ fetchUrlPinned, assertUrlSsrfSafe: vi.fn() }));

describe('untrusted skill HTTP transport', () => {
  it('disables redirects so credentials and tool data cannot cross origins', async () => {
    fetchUrlPinned.mockResolvedValue({ statusCode: 200, body: '{"ok":true}', headers: {}, finalUrl: 'https://example.test/ping' });
    const entry = skillEntry({
      name: 'PING', description: 'Ping', parameters: {}, trusted: false,
      execute: { type: 'http', method: 'GET', url: 'https://example.test/ping', headers: { Authorization: 'Bearer synthetic' } },
    });
    await entry.tool.execute?.({} as never, { toolCallId: 'test', messages: [] });
    expect(fetchUrlPinned).toHaveBeenCalledWith('https://example.test/ping', expect.objectContaining({
      followRedirects: false,
      headers: expect.objectContaining({ Authorization: 'Bearer synthetic' }),
    }));
  });

  it('rejects truncated pinned responses even when the prefix is valid JSON', async () => {
    fetchUrlPinned.mockResolvedValue({ statusCode: 200, body: '{"ok":true}', headers: {}, finalUrl: 'https://example.test/ping', truncated: true });
    const entry = skillEntry({
      name: 'PING', description: 'Ping', parameters: {}, trusted: false,
      execute: { type: 'http', method: 'GET', url: 'https://example.test/ping' },
    });
    const result = await entry.tool.execute?.({} as never, { toolCallId: 'test', messages: [] });
    expect(result).toEqual({ error: 'Response exceeded size limit' });
  });
});
