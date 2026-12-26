import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const SHA256 = /^[a-f0-9]{64}$/;
const RELEASE = /^[a-f0-9]{40}$/;

interface DistManifest {
  dist: Record<string, string>;
  releaseId: string;
  manifestPath: string;
}

function fail(code: string): never {
  throw new Error(code);
}

function readManifest(path: string): Record<string, unknown> {
  let info;
  try { info = lstatSync(path); } catch { return fail('dist_manifest_missing'); }
  if (!info.isFile() || info.isSymbolicLink()) return fail('dist_manifest_invalid');
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { return fail('dist_manifest_invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('dist_manifest_invalid');
  return value as Record<string, unknown>;
}

function inventory(value: unknown): { dist: Record<string, string>; releaseId: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('dist_manifest_invalid');
  const manifest = value as Record<string, unknown>;
  const releaseId = manifest['release'] ?? manifest['revision'];
  if (typeof releaseId !== 'string' || !RELEASE.test(releaseId)) return fail('dist_manifest_release_invalid');
  const raw = manifest['dist'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('dist_inventory_missing');
  const dist: Record<string, string> = {};
  for (const [name, hash] of Object.entries(raw)) {
    const parts = name.split('/');
    if (!name || name.startsWith('/') || name.includes('\\') || parts.some(part => !part || part === '.' || part === '..')
      || typeof hash !== 'string' || !SHA256.test(hash)) return fail('dist_inventory_invalid');
    dist[name] = hash;
  }
  if (!dist['index.js']) return fail('dist_index_missing');
  const pinnedIndex = manifest['distIndexSha256'];
  if (pinnedIndex !== undefined && pinnedIndex !== dist['index.js']) return fail('dist_index_hash_mismatch');
  return { dist, releaseId };
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function actualInventory(distDir: string): Record<string, string> {
  let info;
  try { info = lstatSync(distDir); } catch { return fail('dist_directory_missing'); }
  if (!info.isDirectory() || info.isSymbolicLink()) return fail('dist_directory_invalid');
  const actual: Record<string, string> = {};
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return fail('dist_symlink_forbidden');
      if (stat.isDirectory()) walk(path, relative);
      else if (stat.isFile()) actual[relative] = fileHash(path);
      else return fail('dist_file_invalid');
    }
  };
  walk(distDir, '');
  return actual;
}

export function verifyDistIntegrity(distDir = resolve('dist'), expectedReleaseId?: string): DistManifest {
  const root = dirname(resolve(distDir));
  let manifestPath = join(root, 'release-manifest.json');
  try {
    if (!lstatSync(manifestPath).isFile()) manifestPath = join(root, 'RELEASE.json');
  } catch { manifestPath = join(root, 'RELEASE.json'); }
  const parsed = inventory(readManifest(manifestPath));
  if (expectedReleaseId && parsed.releaseId !== expectedReleaseId) return fail('dist_manifest_release_mismatch');
  const actual = actualInventory(resolve(distDir));
  const names = [...new Set([...Object.keys(parsed.dist), ...Object.keys(actual)])].sort();
  for (const name of names) {
    if (parsed.dist[name] !== actual[name]) return fail('dist_inventory_mismatch');
  }
  return { ...parsed, manifestPath };
}
