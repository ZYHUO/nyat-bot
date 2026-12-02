import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { downloadPlugin, fetchMarketIndex, type PluginHttpRequest } from '../../../src/plugins/market.js';
import type { MarketPlugin } from '../../../src/plugins/schema.js';

const bundle = {
  schemaVersion: 1,
  manifest: {
    schemaVersion: 1, id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: 'Demo plugin',
    permissions: ['skill'], mcpServers: [],
    skills: [{
      name: 'DEMO_PING', description: 'Ping', parameters: {}, trusted: false,
      execute: { type: 'http', url: 'https://example.test/ping', method: 'GET' },
    }],
  },
};
const body = JSON.stringify(bundle);
const sha256 = createHash('sha256').update(body).digest('hex');
const entry: MarketPlugin = {
  id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: 'Demo plugin',
  kinds: ['skill'], permissions: ['skill'], packageUrl: './packages/demo-plugin.json',
  sha256, sizeBytes: Buffer.byteLength(body),
};

function response(value: unknown, statusCode = 200) {
  return { statusCode, body: typeof value === 'string' ? value : JSON.stringify(value), headers: {}, finalUrl: '' };
}

describe('plugin market client', () => {
  it('fetches and validates an index over the injected transport', async () => {
    const request = vi.fn<PluginHttpRequest>(async () => response({ schemaVersion: 1, plugins: [entry] }));
    const index = await fetchMarketIndex('https://market.example.test/index.json', request);
    expect(index.plugins[0]?.id).toBe('demo-plugin');
    expect(request).toHaveBeenCalledWith('https://market.example.test/index.json', expect.objectContaining({ timeoutMs: 15_000, maxBytes: 1024 * 1024 }));
  });

  it('resolves relative package URLs and verifies the exact bytes', async () => {
    const request = vi.fn<PluginHttpRequest>(async () => response(body));
    const downloaded = await downloadPlugin(entry, 'https://market.example.test/index.json', request);
    expect(downloaded.bundle.manifest.id).toBe('demo-plugin');
    expect(downloaded.sha256).toBe(sha256);
    expect(request).toHaveBeenCalledWith('https://market.example.test/packages/demo-plugin.json', expect.objectContaining({ maxBytes: entry.sizeBytes }));
  });

  it('rejects hash mismatches, oversized packages and invalid bundles', async () => {
    await expect(downloadPlugin({ ...entry, sha256: 'b'.repeat(64) }, 'https://market.example.test/index.json', async () => response(body)))
      .rejects.toThrow('plugin_package_hash_mismatch');
    await expect(downloadPlugin({ ...entry, sizeBytes: entry.sizeBytes - 1 }, 'https://market.example.test/index.json', async () => response(body)))
      .rejects.toThrow('plugin_package_too_large');
    await expect(downloadPlugin(entry, 'https://market.example.test/index.json', async () => response('{broken')))
      .rejects.toThrow();
  });

  it('rejects capability metadata that does not match the downloaded bundle', async () => {
    const mcpBundle = {
      schemaVersion: 1,
      manifest: {
        schemaVersion: 1, id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: 'Demo plugin',
        permissions: ['mcp'], skills: [],
        mcpServers: [{ id: 'demo', name: 'Demo', endpoint: 'https://mcp.example.test/rpc', headers: {}, timeoutMs: 5000 }],
      },
    };
    const mcpBody = JSON.stringify(mcpBundle);
    const mcpEntry = { ...entry,
      sha256: createHash('sha256').update(mcpBody).digest('hex'), sizeBytes: Buffer.byteLength(mcpBody) };
    await expect(downloadPlugin(mcpEntry, 'https://market.example.test/index.json', async () => response(mcpBody)))
      .rejects.toThrow('plugin_package_metadata_mismatch');
  });

  it('rejects a body whose size is smaller than the declared exact size', async () => {
    const largerEntry = { ...entry, sizeBytes: entry.sizeBytes + 1 };
    await expect(downloadPlugin(largerEntry, 'https://market.example.test/index.json', async () => response(body)))
      .rejects.toThrow('plugin_package_size_mismatch');
  });

  it('rejects a transport-truncated body even when its prefix matches the declared size', async () => {
    const request = vi.fn<PluginHttpRequest>(async () => ({ ...response(body), truncated: true }));
    await expect(downloadPlugin(entry, 'https://market.example.test/index.json', request))
      .rejects.toThrow('plugin_package_too_large');
  });

  it('rejects non-HTTPS market and package URLs before transport', async () => {
    const request = vi.fn<PluginHttpRequest>();
    await expect(fetchMarketIndex('http://market.example.test/index.json', request)).rejects.toThrow('plugin_market_https_required');
    await expect(fetchMarketIndex('https://user:pass@market.example.test/index.json', request)).rejects.toThrow('plugin_market_https_required');
    await expect(downloadPlugin({ ...entry, packageUrl: 'http://market.example.test/plugin.json' }, 'https://market.example.test/index.json', request))
      .rejects.toThrow('plugin_package_https_required');
    expect(request).not.toHaveBeenCalled();
  });

  it('surfaces transport failures without leaking response bodies', async () => {
    const request = vi.fn<PluginHttpRequest>(async () => response('secret upstream body', 502));
    await expect(fetchMarketIndex('https://market.example.test/index.json', request)).rejects.toThrow('plugin_market_http_502');
  });
});
