import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginStore } from '../../../src/plugins/store.js';
import { pluginBundleSchema, type PluginBundle } from '../../../src/plugins/schema.js';

const bundle: PluginBundle = {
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

function storedHash(value: PluginBundle): string {
  return createHash('sha256').update(JSON.stringify(pluginBundleSchema.parse(value), null, 2) + '\n').digest('hex');
}

let root: string;
let store: PluginStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nyat-plugin-store-'));
  store = new PluginStore(root);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe('installed plugin store', () => {
  it('installs a content-addressed bundle atomically and lists it with private file modes', async () => {
    const record = await store.install(bundle);
    const hash = storedHash(bundle);
    expect(record).toMatchObject({ id: 'demo-plugin', version: '1.0.0', enabled: true, bundleSha256: hash });
    expect(await store.list()).toEqual([{ manifest: bundle.manifest, state: record }]);
    expect((await stat(join(root, 'installed.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, 'bundles', `${hash}.json`))).mode & 0o777).toBe(0o600);
  });

  it('upgrades in place while preserving the enabled choice', async () => {
    await store.install(bundle);
    await store.setEnabled('demo-plugin', false);
    const upgraded = { ...bundle, manifest: { ...bundle.manifest, version: '1.1.0' } };
    const record = await store.install(upgraded);
    expect(record).toMatchObject({ version: '1.1.0', enabled: false, bundleSha256: storedHash(upgraded) });
    expect((await store.getBundle('demo-plugin'))?.manifest.version).toBe('1.1.0');
  });

  it('uninstalls and retains immutable content-addressed bundles for concurrent readers', async () => {
    await store.install(bundle);
    expect(await store.uninstall('missing')).toBe(false);
    expect(await store.uninstall('demo-plugin')).toBe(true);
    expect(await store.list()).toEqual([]);
    await expect(stat(join(root, 'bundles', `${storedHash(bundle)}.json`))).resolves.toBeDefined();
  });

  it('revalidates an installed record across store instances and mutations', async () => {
    const record = await store.install(bundle);
    const other = new PluginStore(root);
    expect(await other.isCurrent(record)).toBe(true);
    await store.setEnabled('demo-plugin', false);
    expect(await other.isCurrent(record)).toBe(false);
    await store.setEnabled('demo-plugin', true);
    expect(await other.isCurrent(record)).toBe(true);
    await store.install({ ...bundle, manifest: { ...bundle.manifest, version: '1.1.0' } });
    expect(await other.isCurrent(record)).toBe(false);
    await store.uninstall('demo-plugin');
    expect(await other.isCurrent(record)).toBe(false);
  });

  it('does not revive an old installed record after an identical reinstall', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const oldRecord = await store.install(bundle);
    await store.uninstall('demo-plugin');
    const reinstalled = await store.install(bundle);
    expect(reinstalled.bundleSha256).toBe(oldRecord.bundleSha256);
    expect(reinstalled.installedAt).toBe(oldRecord.installedAt);
    expect(await store.isCurrent(oldRecord)).toBe(false);
    expect(await store.isCurrent(reinstalled)).toBe(true);
  });

  it('serializes concurrent mutations across store instances', async () => {
    const other = new PluginStore(root);
    const second: PluginBundle = {
      ...bundle,
      manifest: {
        ...bundle.manifest, id: 'second-plugin', name: 'Second',
        skills: [{ ...bundle.manifest.skills[0]!, name: 'SECOND_PING' }],
      },
    };
    await Promise.all([store.install(bundle), other.install(second)]);
    expect((await store.list()).map(view => view.state.id).sort()).toEqual(['demo-plugin', 'second-plugin']);
  });

  it('does not let stale lock reclamation break concurrent mutations', async () => {
    const lockPath = join(root, '.installed.lock');
    await writeFile(lockPath, 'stale-owner', 'utf8');
    const old = new Date(Date.now() - 120_000);
    await utimes(lockPath, old, old);
    const other = new PluginStore(root);
    const second: PluginBundle = {
      ...bundle,
      manifest: {
        ...bundle.manifest, id: 'second-plugin', name: 'Second',
        skills: [{ ...bundle.manifest.skills[0]!, name: 'SECOND_PING' }],
      },
    };
    await Promise.all([store.install(bundle), other.install(second)]);
    expect((await store.list()).map(view => view.state.id).sort()).toEqual(['demo-plugin', 'second-plugin']);
  });

  it('fails closed without committing state when the lock inode changes before commit', async () => {
    await expect(store.install(bundle, {
      beforeCommit: async () => {
        await rename(join(root, '.installed.lock'), join(root, '.installed.lock.old'));
        await writeFile(join(root, '.installed.lock'), 'replacement-owner', 'utf8');
      },
    })).rejects.toThrow('plugin_state_lock_inode_changed');
    await expect(readFile(join(root, 'installed.json'), 'utf8')).rejects.toThrow();
  });

  it('fails closed on corrupt state instead of silently forgetting installed plugins', async () => {
    await writeFile(join(root, 'installed.json'), '{broken', 'utf8');
    await expect(store.list()).rejects.toThrow();
  });

  it('verifies the stored bundle hash on every load', async () => {
    const record = await store.install(bundle);
    const path = join(root, 'bundles', `${record.bundleSha256}.json`);
    await writeFile(path, JSON.stringify({ ...bundle, manifest: { ...bundle.manifest, name: 'Tampered' } }), 'utf8');
    await expect(store.list()).rejects.toThrow('installed_plugin_hash_mismatch');
  });

  it('keeps the previous bundle usable if the state update fails during upgrade', async () => {
    await store.install(bundle);
    const statePath = join(root, 'installed.json');
    const backupPath = join(root, 'installed.backup');
    await rename(statePath, backupPath);
    await mkdir(statePath);
    const upgraded = { ...bundle, manifest: { ...bundle.manifest, version: '1.1.0' } };
    await expect(store.install(upgraded)).rejects.toThrow();
    await rm(statePath, { recursive: true, force: true });
    await rename(backupPath, statePath);
    expect((await store.list())[0]?.manifest.version).toBe('1.0.0');
  });

  it('round-trips state through a new store instance', async () => {
    await store.install(bundle);
    const reopened = new PluginStore(root);
    expect((await reopened.list())[0]?.state.id).toBe('demo-plugin');
    expect(JSON.parse(await readFile(join(root, 'installed.json'), 'utf8'))).toMatchObject({ schemaVersion: 1 });
  });
});
