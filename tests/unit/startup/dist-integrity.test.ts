import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyDistIntegrity } from '../../../src/startup/dist-integrity.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

function fixture(manifestName: 'RELEASE.json' | 'release-manifest.json' = 'RELEASE.json') {
  const root = mkdtempSync(join(tmpdir(), 'nyat-dist-integrity-'));
  roots.push(root);
  const dist = join(root, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'index.js'), 'index-v1');
  writeFileSync(join(dist, 'extra.js'), 'extra-v1');
  const distInventory = { 'index.js': sha256('index-v1'), 'extra.js': sha256('extra-v1') };
  const manifest = manifestName === 'RELEASE.json'
    ? { revision: 'a'.repeat(40), dist: distInventory, distIndexSha256: distInventory['index.js'] }
    : { version: 1, release: 'a'.repeat(40), branch: 'codex/onebot-qq', dist: distInventory };
  const manifestPath = join(root, manifestName);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, dist, manifestPath, distInventory };
}

describe('dist manifest integrity', () => {
  it('accepts an exact RELEASE.json inventory', () => {
    const f = fixture();
    expect(verifyDistIntegrity(f.dist)).toMatchObject({ releaseId: 'a'.repeat(40), manifestPath: f.manifestPath });
  });

  it('accepts a sealed release manifest and pins its release id', () => {
    const f = fixture('release-manifest.json');
    expect(verifyDistIntegrity(f.dist, 'a'.repeat(40)).releaseId).toBe('a'.repeat(40));
    expect(() => verifyDistIntegrity(f.dist, 'b'.repeat(40))).toThrow('dist_manifest_release_mismatch');
  });

  it('rejects changed, missing and extra dist files', () => {
    const changed = fixture();
    writeFileSync(join(changed.dist, 'index.js'), 'tampered');
    expect(() => verifyDistIntegrity(changed.dist)).toThrow('dist_inventory_mismatch');
    const extra = fixture();
    writeFileSync(join(extra.dist, 'unlisted.js'), 'extra');
    expect(() => verifyDistIntegrity(extra.dist)).toThrow('dist_inventory_mismatch');
    const missing = fixture();
    rmSync(join(missing.dist, 'extra.js'));
    expect(() => verifyDistIntegrity(missing.dist)).toThrow('dist_inventory_mismatch');
  });

  it('rejects symlinks and invalid inventory entries', () => {
    const linked = fixture();
    symlinkSync(join(linked.dist, 'index.js'), join(linked.dist, 'linked.js'));
    expect(() => verifyDistIntegrity(linked.dist)).toThrow('dist_symlink_forbidden');
    const invalid = fixture();
    const manifest = JSON.parse(readFileSync(invalid.manifestPath, 'utf8')) as { dist: Record<string, string> };
    manifest.dist['../escape.js'] = sha256('escape');
    writeFileSync(invalid.manifestPath, JSON.stringify(manifest));
    expect(() => verifyDistIntegrity(invalid.dist)).toThrow('dist_inventory_invalid');
  });

  it('fails closed when the manifest or index entry is missing', () => {
    const f = fixture();
    rmSync(f.manifestPath);
    expect(() => verifyDistIntegrity(f.dist)).toThrow('dist_manifest_missing');
    writeFileSync(f.manifestPath, JSON.stringify({ revision: 'a'.repeat(40), dist: {} }));
    expect(() => verifyDistIntegrity(f.dist)).toThrow('dist_index_missing');
  });
});
