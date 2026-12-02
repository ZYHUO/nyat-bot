import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { marketIndexSchema, pluginBundleSchema, type PluginBundle } from './schema.js';
import type { PluginMarketplaceStore } from './marketplace-store.js';

export interface BuiltinMarketplaceBundle {
  bundle: PluginBundle;
  raw: string;
}

export function loadBuiltinMarketplaceBundles(root = process.cwd()): BuiltinMarketplaceBundle[] {
  const indexPath = resolve(root, 'marketplace/index.json');
  const index = marketIndexSchema.parse(JSON.parse(readFileSync(indexPath, 'utf8')));
  return index.plugins.map((entry) => {
    const packagePath = resolve(root, 'marketplace', entry.packageUrl.replace(/^\.\//, ''));
    if (!packagePath.startsWith(`${resolve(root, 'marketplace')}${sep}`)) throw new Error('unsafe_builtin_package_path');
    const raw = readFileSync(packagePath, 'utf8');
    const sha256 = createHash('sha256').update(raw).digest('hex');
    if (sha256 !== entry.sha256 || Buffer.byteLength(raw) !== entry.sizeBytes) {
      throw new Error(`builtin_package_hash_mismatch:${entry.id}`);
    }
    return { bundle: pluginBundleSchema.parse(JSON.parse(raw)), raw };
  });
}

/** Publish checked-in examples as owner-approved builtins without calling an AI provider. */
export function seedBuiltinMarketplace(store: PluginMarketplaceStore, entries: BuiltinMarketplaceBundle[]): number {
  let inserted = 0;
  for (const entry of entries) {
    const sha256 = createHash('sha256').update(entry.raw).digest('hex');
    const result = store.publishBuiltin({
      bundle: entry.bundle,
      raw: entry.raw,
      sha256,
      sizeBytes: Buffer.byteLength(entry.raw),
    });
    if (result === 'inserted') inserted += 1;
  }
  return inserted;
}
