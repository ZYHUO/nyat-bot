import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PluginMarketplaceStore } from '../../../src/plugins/marketplace-store.js';
import { loadBuiltinMarketplaceBundles, seedBuiltinMarketplace } from '../../../src/plugins/marketplace-seed.js';
import { pluginBundleSchema } from '../../../src/plugins/schema.js';

function bundle() {
  return pluginBundleSchema.parse({
    schemaVersion: 1,
    manifest: {
      schemaVersion: 1,
      id: 'builtin-seed',
      name: 'Builtin Seed',
      version: '1.0.0',
      description: 'Checked-in marketplace example.',
      author: 'NyatBot',
      permissions: ['skill'],
      skills: [{
        name: 'BUILTIN_SEED',
        description: 'Return a fixed response.',
        parameters: {},
        trusted: false,
        execute: { type: 'http', method: 'GET', url: 'https://example.com/data.json' },
      }],
      mcpServers: [],
    },
  });
}

describe('seedBuiltinMarketplace', () => {
  it('loads the checked-in market index and package files', () => {
    const entries = loadBuiltinMarketplaceBundles(process.cwd());
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(new Set(entries.map((entry) => entry.bundle.manifest.id)).size).toBe(entries.length);
    expect(entries.map((entry) => entry.bundle.manifest.id)).toContain('skill-httpbin-echo');
  });

  it('publishes checked-in examples once and is idempotent across restarts', () => {
    const db = new Database(':memory:');
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0137_plugin_marketplace.sql'), 'utf8'));
    db.exec(readFileSync(resolve(process.cwd(), 'migrations/0138_plugin_marketplace_catalog.sql'), 'utf8'));
    const store = new PluginMarketplaceStore(db);
    const value = bundle();
    const raw = JSON.stringify(value);
    expect(seedBuiltinMarketplace(store, [{ bundle: value, raw }])).toBe(1);
    expect(seedBuiltinMarketplace(store, [{ bundle: value, raw }])).toBe(0);
    const approved = store.listApproved();
    expect(approved).toHaveLength(1);
    expect(approved[0]?.source).toBe('builtin');
    expect(approved[0]?.packageSha256).toBe(createHash('sha256').update(raw).digest('hex'));
    db.close();
  });
});
