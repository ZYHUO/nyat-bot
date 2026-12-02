import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marketIndexSchema, pluginBundleSchema, type MarketPlugin, type PluginBundle } from '../src/plugins/schema.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const examplesDir = join(root, 'marketplace', 'examples');
const packagesDir = join(root, 'marketplace', 'packages');

async function buildExampleBundles(): Promise<PluginBundle[]> {
  let files: string[];
  try { files = (await readdir(examplesDir)).filter(name => name.endsWith('.plugin.json')).sort(); }
  catch { return []; }
  return Promise.all(files.map(async file => pluginBundleSchema.parse(JSON.parse(await readFile(join(examplesDir, file), 'utf8')))));
}

async function main(): Promise<void> {
  await mkdir(packagesDir, { recursive: true });
  const bundles = await buildExampleBundles();
  const ids = new Set<string>();
  const entries: MarketPlugin[] = [];
  for (const bundle of bundles) {
    if (ids.has(bundle.manifest.id)) throw new Error(`duplicate plugin id: ${bundle.manifest.id}`);
    ids.add(bundle.manifest.id);
    const body = JSON.stringify(bundle, null, 2) + '\n';
    const sha256 = createHash('sha256').update(body).digest('hex');
    const packageFile = `${bundle.manifest.id}.json`;
    await writeFile(join(packagesDir, packageFile), body, 'utf8');
    entries.push({
      id: bundle.manifest.id,
      name: bundle.manifest.name,
      version: bundle.manifest.version,
      description: bundle.manifest.description,
      ...(bundle.manifest.author ? { author: bundle.manifest.author } : {}),
      kinds: [...new Set(bundle.manifest.permissions)],
      permissions: bundle.manifest.permissions,
      packageUrl: `./packages/${packageFile}`,
      sha256,
      sizeBytes: Buffer.byteLength(body, 'utf8'),
    });
  }
  entries.sort((a, b) => a.id.localeCompare(b.id));
  const index = marketIndexSchema.parse({ schemaVersion: 1, plugins: entries });
  await writeFile(join(root, 'marketplace', 'index.json'), JSON.stringify(index, null, 2) + '\n', 'utf8');
  console.log(`Built ${entries.length} plugin packages: ${entries.map(entry => entry.id).join(', ')}`);
}

await main();
