import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { marketIndexSchema, pluginBundleSchema } from '../../../src/plugins/schema.js';

const root = join(process.cwd(), 'marketplace');

describe('checked-in plugin marketplace', () => {
  it('indexes every bundled package with an exact size and SHA-256', async () => {
    const index = marketIndexSchema.parse(JSON.parse(await readFile(join(root, 'index.json'), 'utf8')));
    expect(index.plugins.length).toBeGreaterThanOrEqual(2);
    for (const entry of index.plugins) {
      const relative = entry.packageUrl.replace(/^\.\//, '');
      const body = await readFile(join(root, relative), 'utf8');
      expect(Buffer.byteLength(body), entry.id).toBe(entry.sizeBytes);
      expect(createHash('sha256').update(body).digest('hex'), entry.id).toBe(entry.sha256);
      const bundle = pluginBundleSchema.parse(JSON.parse(body));
      expect(bundle.manifest.id).toBe(entry.id);
      expect(bundle.manifest.version).toBe(entry.version);
    }
  });

  it('includes both skill and MCP plugin examples', async () => {
    const index = marketIndexSchema.parse(JSON.parse(await readFile(join(root, 'index.json'), 'utf8')));
    expect(index.plugins.some(entry => entry.kinds.includes('skill'))).toBe(true);
    expect(index.plugins.some(entry => entry.kinds.includes('mcp'))).toBe(true);
  });
});
