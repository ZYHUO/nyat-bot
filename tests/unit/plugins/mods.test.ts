import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadModPackage, normalizeModBundle } from '../../../src/plugins/mods.js';
import { ModManager } from '../../../src/plugins/mods-manager.js';
import { PluginManager } from '../../../src/plugins/manager.js';
import { PluginMarketplaceStore } from '../../../src/plugins/marketplace-store.js';
import { pluginBundleSchema } from '../../../src/plugins/schema.js';

function mod(version = '1.0.0') {
  return {
    schemaVersion: 1 as const,
    type: 'mod' as const,
    manifest: {
      schemaVersion: 1 as const,
      id: 'demo-mod',
      name: 'Demo Mod',
      version,
      description: 'A local mod.',
      skills: [{
        name: 'DEMO_MOD_PING',
        description: 'Ping a host.',
        parameters: {},
        trusted: false,
        execute: { type: 'http' as const, method: 'GET' as const, url: 'https://example.com/{{host}}' },
      }],
      mcpServers: [],
    },
  };
}

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nyat-mods-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('unified mod packages', () => {
  it('normalizes an embedded mod and derives permissions', () => {
    const bundle = normalizeModBundle(mod());
    expect(bundle.manifest.id).toBe('demo-mod');
    expect(bundle.manifest.permissions).toEqual(['skill']);
    expect(bundle.manifest.skills[0]?.name).toBe('DEMO_MOD_PING');
  });

  it('loads a directory mod with separate skill files', async () => {
    const dir = join(root, 'directory-mod');
    await mkdir(join(dir, 'skills'), { recursive: true });
    await writeFile(join(dir, 'mod.json'), JSON.stringify({ ...mod(), manifest: { ...mod().manifest, skills: undefined } }));
    await writeFile(join(dir, 'skills', 'PING.json'), JSON.stringify(mod().manifest.skills[0]));
    const loaded = await loadModPackage(dir);
    expect(loaded.bundle.manifest.skills).toHaveLength(1);
    expect(loaded.sizeBytes).toBe(Buffer.byteLength(loaded.raw));
  });

  it('rejects script skills in mod packages', async () => {
    const value = mod();
    value.manifest.skills[0]!.execute = { type: 'script', command: 'sh' } as never;
    expect(() => normalizeModBundle(value)).toThrow();
  });

  it('installs and updates a local mod without contacting a remote market', async () => {
    const modsDir = join(root, 'mods');
    await mkdir(modsDir);
    await writeFile(join(modsDir, 'demo.mod.json'), JSON.stringify(mod()));
    const manager = new ModManager({
      pluginManager: new PluginManager({ rootDir: join(root, 'state'), indexUrl: '' }),
      localDir: modsDir,
    });
    expect(await manager.searchMarket('demo')).toHaveLength(1);
    expect(await manager.install('demo-mod')).toMatchObject({ id: 'demo-mod', version: '1.0.0' });
    await writeFile(join(modsDir, 'demo.mod.json'), JSON.stringify(mod('1.1.0')));
    expect(await manager.listUpdates()).toEqual([{ id: 'demo-mod', installedVersion: '1.0.0', marketVersion: '1.1.0' }]);
    expect(await manager.update('demo-mod')).toMatchObject({ version: '1.1.0' });
  });

  it('installs an approved mod from the private marketplace store', async () => {
    const db = new Database(':memory:');
    try {
      for (const file of ['0137_plugin_marketplace.sql', '0138_plugin_marketplace_catalog.sql']) {
        db.exec(readFileSync(join(process.cwd(), 'migrations', file), 'utf8'));
      }
      const store = new PluginMarketplaceStore(db);
      const bundle = pluginBundleSchema.parse(normalizeModBundle(mod()));
      const raw = JSON.stringify(bundle);
      const submission = store.submit({ bundle, raw, sha256: createHash('sha256').update(raw).digest('hex'), sizeBytes: Buffer.byteLength(raw) });
      store.updateAiReview(submission.id, { decision: 'approve', risk: 'low', reasons: ['safe'], summary: 'safe', reviewedAt: Date.now() });
      store.approve(submission.id, 'ok');
      expect(store.listApproved()).toHaveLength(1);
      expect(pluginBundleSchema.safeParse(JSON.parse(store.getApprovedPackage('demo-mod')!.packageJson)).success).toBe(true);
      const manager = new ModManager({
        pluginManager: new PluginManager({ rootDir: join(root, 'state'), indexUrl: '' }),
        marketStore: store,
      });
      expect(await manager.install('demo-mod')).toMatchObject({ id: 'demo-mod', version: '1.0.0' });
    } finally { db.close(); }
  });
});
