import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import {
  MAX_PLUGIN_PACKAGE_BYTES,
  modBundleSchema,
  pluginBundleSchema,
  pluginManifestSchema,
  type MarketPlugin,
  type ModBundle,
  type PluginBundle,
} from './schema.js';

export interface LoadedMod {
  bundle: PluginBundle;
  raw: string;
  sha256: string;
  sizeBytes: number;
  source: string;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function readLimitedText(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('mod_file_invalid');
  if (info.size > MAX_PLUGIN_PACKAGE_BYTES) throw new Error('mod_package_too_large');
  const body = await readFile(path, 'utf8');
  if (Buffer.byteLength(body, 'utf8') > MAX_PLUGIN_PACKAGE_BYTES) throw new Error('mod_package_too_large');
  return body;
}

function parseJson(raw: string, code: string): unknown {
  try { return JSON.parse(raw); } catch { throw new Error(code); }
}

export function normalizeModBundle(value: unknown, directorySkills: unknown[] = []): PluginBundle {
  const direct = pluginBundleSchema.safeParse(value);
  if (direct.success) return direct.data;
  const parsed = modBundleSchema.parse(value);
  const input: ModBundle['manifest'] = parsed.manifest;
  const skills = input.skills ?? directorySkills;
  const permissions = input.permissions ?? [
    ...(skills.length ? ['skill' as const] : []),
    ...(input.mcpServers.length ? ['mcp' as const] : []),
  ];
  const manifest = pluginManifestSchema.parse({
    schemaVersion: 1,
    id: input.id,
    name: input.name,
    version: input.version,
    description: input.description,
    ...(input.author ? { author: input.author } : {}),
    permissions,
    skills,
    mcpServers: input.mcpServers,
  });
  return { schemaVersion: 1, manifest };
}

async function loadDirectorySkills(root: string, manifest: ModBundle['manifest']): Promise<unknown[]> {
  if (manifest.skills !== undefined) return manifest.skills;
  const skillsDir = join(root, 'skills');
  let entries;
  try { entries = await readdir(skillsDir, { withFileTypes: true }); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name));
  if (files.length > 32) throw new Error('mod_too_many_skills');
  const skills: unknown[] = [];
  for (const entry of files) {
    const path = join(skillsDir, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('mod_skill_file_invalid');
    skills.push(parseJson(await readLimitedText(path), 'mod_skill_invalid'));
  }
  return skills;
}

export async function loadModPackage(source: string): Promise<LoadedMod> {
  const absolute = resolve(source);
  const info = await lstat(absolute);
  let root = absolute;
  let manifestPath = absolute;
  if (info.isDirectory()) {
    root = absolute;
    manifestPath = join(root, 'mod.json');
  } else if (!info.isFile() || info.isSymbolicLink() || !absolute.endsWith('.json')) {
    throw new Error('mod_file_invalid');
  }
  const rawManifest = await readLimitedText(manifestPath);
  const parsed = modBundleSchema.parse(parseJson(rawManifest, 'mod_manifest_invalid'));
  const directorySkills = info.isDirectory() ? await loadDirectorySkills(root, parsed.manifest) : [];
  const bundle = normalizeModBundle(parsed, directorySkills);
  const raw = JSON.stringify(bundle, null, 2) + '\n';
  const sha256 = createHash('sha256').update(raw).digest('hex');
  return { bundle, raw, sha256, sizeBytes: Buffer.byteLength(raw), source: absolute };
}

export async function loadLocalMods(rootDir: string): Promise<LoadedMod[]> {
  const root = await realpath(resolve(rootDir));
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  const loaded: LoadedMod[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && entry.name.endsWith('.mod.json')) {
      loaded.push(await loadModPackage(path));
    } else if (entry.isDirectory()) {
      try { loaded.push(await loadModPackage(path)); }
      catch (error) { if (isMissing(error)) continue; throw error; }
    }
  }
  return loaded;
}

export function modMarketEntry(mod: LoadedMod): MarketPlugin {
  return {
    id: mod.bundle.manifest.id,
    name: mod.bundle.manifest.name,
    version: mod.bundle.manifest.version,
    description: mod.bundle.manifest.description,
    ...(mod.bundle.manifest.author ? { author: mod.bundle.manifest.author } : {}),
    kinds: [...mod.bundle.manifest.permissions],
    permissions: [...mod.bundle.manifest.permissions],
    packageUrl: `./mods/${mod.bundle.manifest.id}`,
    sha256: mod.sha256,
    sizeBytes: mod.sizeBytes,
  };
}

export function modSourceLabel(source: string): string {
  const rel = relative(resolve('.'), source);
  return rel.startsWith('..') ? source : rel.split(sep).join('/');
}
