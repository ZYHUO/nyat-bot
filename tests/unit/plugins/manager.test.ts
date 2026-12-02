import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginManager } from '../../../src/plugins/manager.js';
import type { PluginHttpRequest } from '../../../src/plugins/market.js';
import type { PluginBundle } from '../../../src/plugins/schema.js';

const bundle: PluginBundle = {
  schemaVersion: 1,
  manifest: {
    schemaVersion: 1, id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0', description: 'A useful demo',
    permissions: ['skill'], mcpServers: [],
    skills: [{
      name: 'DEMO_PING', description: 'Ping', parameters: {}, trusted: false,
      execute: { type: 'http', url: 'https://example.test/ping', method: 'GET' },
    }],
  },
};
const body = JSON.stringify(bundle);
const sha256 = createHash('sha256').update(body).digest('hex');
const entry = {
  id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0', description: 'A useful demo',
  kinds: ['skill'], permissions: ['skill'], packageUrl: './packages/demo-plugin.json', sha256,
  sizeBytes: Buffer.byteLength(body),
};

function transport(): PluginHttpRequest {
  return async url => ({
    statusCode: 200,
    body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [entry] }) : body,
    headers: {}, finalUrl: url,
  });
}

let root: string;
let manager: PluginManager;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nyat-plugin-manager-'));
  manager = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request: transport() });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('plugin manager', () => {
  it('searches the market by id, name and description', async () => {
    expect(await manager.searchMarket('demo')).toHaveLength(1);
    expect(await manager.searchMarket('useful')).toHaveLength(1);
    expect(await manager.searchMarket('missing')).toHaveLength(0);
  });

  it('gets one market entry by id and rejects unknown ids', async () => {
    expect(await manager.getMarketEntry('demo-plugin')).toMatchObject({ id: 'demo-plugin', version: '1.0.0' });
    await expect(manager.getMarketEntry('missing')).rejects.toThrow('plugin_not_in_market');
  });

  it('installs a verified package and persists enabled state', async () => {
    const installed = await manager.install('demo-plugin');
    expect(installed).toMatchObject({ id: 'demo-plugin', version: '1.0.0', enabled: true });
    expect(await manager.listInstalled()).toEqual([{ manifest: bundle.manifest, state: installed }]);
  });

  it('rejects updates for missing plugins and unchanged market versions', async () => {
    await expect(manager.update('demo-plugin')).rejects.toThrow('plugin_not_installed');
    await manager.install('demo-plugin');
    await expect(manager.update('demo-plugin')).rejects.toThrow('plugin_update_unavailable');
  });

  it('rejects unknown plugins and built-in tool name collisions', async () => {
    await expect(manager.install('missing')).rejects.toThrow('plugin_not_in_market');
    const collision = { ...bundle, manifest: { ...bundle.manifest, id: 'collision', skills: [{ ...bundle.manifest.skills[0]!, name: 'SEARCH' }] } };
    const collisionBody = JSON.stringify(collision);
    const collisionEntry = { ...entry, id: 'collision', name: 'Collision', packageUrl: './packages/collision.json',
      sha256: createHash('sha256').update(collisionBody).digest('hex'), sizeBytes: Buffer.byteLength(collisionBody) };
    const request: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [collisionEntry] }) : collisionBody,
      headers: {}, finalUrl: url });
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    await expect(other.install('collision')).rejects.toThrow('plugin_skill_name_reserved');
  });

  it('rejects collisions with skills already loaded from SKILLS_DIR', async () => {
    const builtinDir = join(root, 'builtin-skills');
    await mkdir(builtinDir, { recursive: true });
    await writeFile(join(builtinDir, 'WEATHER.json'), JSON.stringify({ ...bundle.manifest.skills[0], name: 'WEATHER' }), 'utf8');
    const collision = { ...bundle, manifest: { ...bundle.manifest, id: 'weather-collision', skills: [{ ...bundle.manifest.skills[0]!, name: 'WEATHER' }] } };
    const collisionBody = JSON.stringify(collision);
    const collisionEntry = { ...entry, id: 'weather-collision', name: 'Weather', packageUrl: './packages/weather.json',
      sha256: createHash('sha256').update(collisionBody).digest('hex'), sizeBytes: Buffer.byteLength(collisionBody) };
    const request: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [collisionEntry] }) : collisionBody,
      headers: {}, finalUrl: url });
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request, builtinSkillsDir: builtinDir });
    await expect(other.install('weather-collision')).rejects.toThrow('plugin_skill_name_reserved');
  });

  it('rejects collisions with the authoritative built-in tool registry', async () => {
    const collision = { ...bundle, manifest: { ...bundle.manifest, id: 'registry-collision', skills: [{ ...bundle.manifest.skills[0]!, name: 'SEND_TO_CHAT' }] } };
    const collisionBody = JSON.stringify(collision);
    const collisionEntry = { ...entry, id: 'registry-collision', name: 'Registry Collision', packageUrl: './packages/registry.json',
      sha256: createHash('sha256').update(collisionBody).digest('hex'), sizeBytes: Buffer.byteLength(collisionBody) };
    const request: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [collisionEntry] }) : collisionBody,
      headers: {}, finalUrl: url });
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request,
      builtinToolNames: async () => ['SEND_TO_CHAT'] });
    await expect(other.install('registry-collision')).rejects.toThrow('plugin_skill_name_reserved');
  });

  it('updates an installed skill plugin without colliding with its own previous names', async () => {
    await manager.install('demo-plugin');
    await manager.setEnabled('demo-plugin', false);
    const upgraded = { ...bundle, manifest: { ...bundle.manifest, version: '1.1.0' } };
    const upgradedBody = JSON.stringify(upgraded);
    const upgradedEntry = { ...entry, version: '1.1.0', packageUrl: './packages/demo-plugin.json',
      sha256: createHash('sha256').update(upgradedBody).digest('hex'), sizeBytes: Buffer.byteLength(upgradedBody) };
    const request: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [upgradedEntry] }) : upgradedBody,
      headers: {}, finalUrl: url });
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    expect(await other.listUpdates()).toEqual([{ id: 'demo-plugin', installedVersion: '1.0.0', marketVersion: '1.1.0' }]);
    const installed = await other.install('demo-plugin');
    expect(installed).toMatchObject({ version: '1.1.0', enabled: false });
    expect(await other.listUpdates()).toEqual([]);
  });

  it('detects updates across arbitrary-precision numeric prerelease identifiers', async () => {
    const installedBundle = { ...bundle, manifest: { ...bundle.manifest, version: '1.0.0-9007199254740992' } };
    const installedBody = JSON.stringify(installedBundle);
    const installedEntry = { ...entry, version: installedBundle.manifest.version,
      sha256: createHash('sha256').update(installedBody).digest('hex'), sizeBytes: Buffer.byteLength(installedBody) };
    const installedRequest: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [installedEntry] }) : installedBody,
      headers: {}, finalUrl: url });
    const installer = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request: installedRequest });
    await installer.install('demo-plugin');

    const marketBundle = { ...bundle, manifest: { ...bundle.manifest, version: '1.0.0-9007199254740993' } };
    const marketBody = JSON.stringify(marketBundle);
    const marketEntry = { ...entry, version: marketBundle.manifest.version,
      sha256: createHash('sha256').update(marketBody).digest('hex'), sizeBytes: Buffer.byteLength(marketBody) };
    const marketRequest: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [marketEntry] }) : marketBody,
      headers: {}, finalUrl: url });
    const checker = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request: marketRequest });
    expect(await checker.listUpdates()).toEqual([{
      id: 'demo-plugin', installedVersion: '1.0.0-9007199254740992', marketVersion: '1.0.0-9007199254740993',
    }]);
  });

  it('rejects downgrades and preserves the installed version', async () => {
    const installedBundle = { ...bundle, manifest: { ...bundle.manifest, version: '2.0.0' } };
    const installedBody = JSON.stringify(installedBundle);
    const installedEntry = { ...entry, version: '2.0.0',
      sha256: createHash('sha256').update(installedBody).digest('hex'), sizeBytes: Buffer.byteLength(installedBody) };
    const installedRequest: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [installedEntry] }) : installedBody,
      headers: {}, finalUrl: url });
    const installer = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request: installedRequest });
    await installer.install('demo-plugin');

    const older = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request: transport() });
    await expect(older.update('demo-plugin')).rejects.toThrow('plugin_update_unavailable');
    expect((await older.listInstalled())[0]?.state.version).toBe('2.0.0');
  });

  it('does not recreate a plugin uninstalled while an update package is downloading', async () => {
    await manager.install('demo-plugin');
    const upgraded = { ...bundle, manifest: { ...bundle.manifest, version: '1.1.0' } };
    const upgradedBody = JSON.stringify(upgraded);
    const upgradedEntry = { ...entry, version: '1.1.0',
      sha256: createHash('sha256').update(upgradedBody).digest('hex'), sizeBytes: Buffer.byteLength(upgradedBody) };
    let releaseDownload!: () => void;
    let markStarted!: () => void;
    const downloadGate = new Promise<void>(resolve => { releaseDownload = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const request: PluginHttpRequest = async url => {
      if (url.endsWith('/index.json')) return { statusCode: 200,
        body: JSON.stringify({ schemaVersion: 1, plugins: [upgradedEntry] }), headers: {}, finalUrl: url };
      markStarted();
      await downloadGate;
      return { statusCode: 200, body: upgradedBody, headers: {}, finalUrl: url };
    };
    const updater = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    const updating = updater.update('demo-plugin');
    await started;
    expect(await manager.uninstall('demo-plugin')).toBe(true);
    releaseDownload();
    await expect(updating).rejects.toThrow('plugin_not_installed');
    expect(await updater.listInstalled()).toEqual([]);
  });

  it('serializes concurrent installs so colliding plugins cannot both commit', async () => {
    const first = { ...bundle, manifest: { ...bundle.manifest, id: 'plugin-a' } };
    const second = { ...bundle, manifest: { ...bundle.manifest, id: 'plugin-b' } };
    const entries = [first, second].map(value => {
      const packageBody = JSON.stringify(value);
      return { ...entry, id: value.manifest.id, name: value.manifest.name,
        packageUrl: `./packages/${value.manifest.id}.json`,
        sha256: createHash('sha256').update(packageBody).digest('hex'), sizeBytes: Buffer.byteLength(packageBody) };
    });
    const request: PluginHttpRequest = async url => {
      if (url.endsWith('/index.json')) return { statusCode: 200, body: JSON.stringify({ schemaVersion: 1, plugins: entries }), headers: {}, finalUrl: url };
      const value = entries.find(item => url.endsWith(item.packageUrl.slice(1)))!;
      const packageBody = JSON.stringify(value.id === 'plugin-a' ? first : second);
      return { statusCode: 200, body: packageBody, headers: {}, finalUrl: url };
    };
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    const results = await Promise.allSettled([other.install('plugin-a'), other.install('plugin-b')]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(Error);
    expect((rejected.reason as Error).message).toMatch(/^plugin_skill_name_reserved/);
  });

  it('serializes concurrent installs across manager instances so colliding plugins cannot both commit', async () => {
    const first = { ...bundle, manifest: { ...bundle.manifest, id: 'plugin-a' } };
    const second = { ...bundle, manifest: { ...bundle.manifest, id: 'plugin-b' } };
    const entries = [first, second].map(value => {
      const packageBody = JSON.stringify(value);
      return { ...entry, id: value.manifest.id, name: value.manifest.name,
        packageUrl: `./packages/${value.manifest.id}.json`,
        sha256: createHash('sha256').update(packageBody).digest('hex'), sizeBytes: Buffer.byteLength(packageBody) };
    });
    const request: PluginHttpRequest = async url => {
      if (url.endsWith('/index.json')) return { statusCode: 200, body: JSON.stringify({ schemaVersion: 1, plugins: entries }), headers: {}, finalUrl: url };
      const value = entries.find(item => url.endsWith(item.packageUrl.slice(1)))!;
      const packageBody = JSON.stringify(value.id === 'plugin-a' ? first : second);
      return { statusCode: 200, body: packageBody, headers: {}, finalUrl: url };
    };
    const a = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    const b = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    const results = await Promise.allSettled([a.install('plugin-a'), b.install('plugin-b')]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await a.listInstalled()).map(view => view.state.id)).toHaveLength(1);
  });

  it('reserves the dynamic jargon tool name', async () => {
    const collision = { ...bundle, manifest: { ...bundle.manifest, id: 'jargon-collision', skills: [{ ...bundle.manifest.skills[0]!, name: 'QUERY_JARGON' }] } };
    const collisionBody = JSON.stringify(collision);
    const collisionEntry = { ...entry, id: 'jargon-collision', name: 'Jargon', packageUrl: './packages/jargon.json',
      sha256: createHash('sha256').update(collisionBody).digest('hex'), sizeBytes: Buffer.byteLength(collisionBody) };
    const request: PluginHttpRequest = async url => ({ statusCode: 200,
      body: url.endsWith('/index.json') ? JSON.stringify({ schemaVersion: 1, plugins: [collisionEntry] }) : collisionBody,
      headers: {}, finalUrl: url });
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    await expect(other.install('jargon-collision')).rejects.toThrow('plugin_skill_name_reserved');
  });

  it('disables, re-enables and uninstalls without leaving state behind', async () => {
    await manager.install('demo-plugin');
    expect(await manager.setEnabled('demo-plugin', false)).toBe(true);
    expect((await manager.listInstalled())[0]?.state.enabled).toBe(false);
    expect(await manager.setEnabled('demo-plugin', true)).toBe(true);
    expect(await manager.uninstall('demo-plugin')).toBe(true);
    expect(await manager.listInstalled()).toEqual([]);
    expect(await manager.setEnabled('demo-plugin', false)).toBe(false);
  });

  it('does not call the market for installed-only operations', async () => {
    const request = vi.fn(transport());
    const other = new PluginManager({ rootDir: root, indexUrl: 'https://market.example.test/index.json', request });
    await other.install('demo-plugin');
    request.mockClear();
    await other.listInstalled();
    await other.setEnabled('demo-plugin', false);
    await other.uninstall('demo-plugin');
    expect(request).not.toHaveBeenCalled();
  });
});
