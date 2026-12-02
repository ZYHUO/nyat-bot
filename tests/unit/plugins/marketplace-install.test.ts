import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginManager } from '../../../src/plugins/manager.js';
import type { PluginHttpRequest } from '../../../src/plugins/market.js';
import { loadInstalledPluginTools } from '../../../src/plugins/runtime.js';
import { PluginStore } from '../../../src/plugins/store.js';

const marketRoot = join(process.cwd(), 'marketplace');
const indexUrl = 'https://market.example.test/index.json';
const request: PluginHttpRequest = async url => {
  const relative = new URL(url).pathname.replace(/^\//, '');
  const body = await readFile(join(marketRoot, relative), 'utf8');
  return { statusCode: 200, body, headers: {}, finalUrl: url };
};

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nyat-plugin-market-e2e-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('checked-in market install-to-tool path', () => {
  it('installs a real skill package and exposes its tool without restarting', async () => {
    const manager = new PluginManager({ rootDir: root, indexUrl, request, builtinSkillsDir: join(process.cwd(), 'skills') });
    const matches = await manager.searchMarket('httpbin');
    expect(matches.map(entry => entry.id)).toContain('skill-httpbin-echo');
    const record = await manager.install('skill-httpbin-echo');
    expect(record).toMatchObject({ id: 'skill-httpbin-echo', enabled: true });
    expect(record.bundleSha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await new PluginStore(root).getBundle('skill-httpbin-echo'))?.manifest.id).toBe('skill-httpbin-echo');
    const tools = await loadInstalledPluginTools({ store: new PluginStore(root) });
    expect(tools.HTTPBIN_ECHO?.tool.description).toContain('Echo');
  });
});
