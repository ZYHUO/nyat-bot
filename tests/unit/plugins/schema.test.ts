import { describe, expect, it } from 'vitest';
import {
  installedStateSchema, marketIndexSchema, modBundleSchema, pluginBundleSchema, pluginManifestSchema,
} from '../../../src/plugins/schema.js';

const skill = {
  name: 'PING',
  description: 'Ping a host',
  parameters: { host: { type: 'string' as const, description: 'Host name' } },
  trusted: false,
  execute: { type: 'http' as const, url: 'https://example.com/{{host}}', method: 'GET' as const },
};

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1 as const,
    id: 'demo-plugin',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'A demo plugin',
    author: 'tests',
    permissions: ['skill'] as string[],
    skills: [skill],
    mcpServers: [],
    ...overrides,
  };
}

function bundle(overrides: Record<string, unknown> = {}) {
  return { schemaVersion: 1 as const, manifest: manifest(), ...overrides };
}

describe('mod package schema', () => {
  it('accepts a mod manifest with optional permissions and embedded skills', () => {
    const parsed = modBundleSchema.parse(bundle({ manifest: { ...manifest(), type: 'mod', permissions: undefined } }));
    expect(parsed.manifest.type).toBe('mod');
    expect(parsed.manifest.permissions).toBeUndefined();
    expect(parsed.manifest.skills).toHaveLength(1);
  });
});

describe('plugin package schema', () => {
  it('accepts a data-only skill bundle and normalizes defaults', () => {
    const parsed = pluginBundleSchema.parse(bundle());
    expect(parsed.manifest.id).toBe('demo-plugin');
    expect(parsed.manifest.skills[0]?.parameters.host?.type).toBe('string');
  });

  it('enforces strict semantic versions while allowing large numeric identifiers', () => {
    expect(pluginManifestSchema.safeParse(manifest({ version: '1.0.0-9007199254740993' })).success).toBe(true);
    expect(pluginManifestSchema.safeParse(manifest({ version: '01.0.0' })).success).toBe(false);
    expect(pluginManifestSchema.safeParse(manifest({ version: '1.0.0-01' })).success).toBe(false);
    expect(pluginManifestSchema.safeParse(manifest({ version: '1.0.0-alpha..1' })).success).toBe(false);
    expect(pluginManifestSchema.safeParse(manifest({ version: '1.0.0+' })).success).toBe(false);
  });

  it('normalizes marketplace skills to the SSRF-safe untrusted transport', () => {
    const parsed = pluginManifestSchema.parse(manifest({ skills: [{ ...skill, trusted: true,
      execute: { ...skill.execute, allowedHosts: ['example.com'] } }] }));
    expect(parsed.skills[0]?.trusted).toBe(false);
    expect(parsed.skills[0]?.execute.type === 'http' && parsed.skills[0].execute.allowedHosts).toBeUndefined();
  });

  it('rejects script execution and manifests with no capabilities', () => {
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, execute: { type: 'script', command: 'sh' } }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ skills: [], permissions: [] }))).toThrow();
  });

  it('rejects duplicate skill names and unsafe identifiers', () => {
    expect(() => pluginManifestSchema.parse(manifest({ skills: [skill, skill] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ id: '../escape' }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, name: 'bad-name' }] }))).toThrow();
  });

  it('rejects overlong tool names and the reserved MCP namespace', () => {
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, name: 'A'.repeat(65) }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, name: 'MCP_DEMO_ECHO' }] }))).toThrow();
  });

  it('bounds plugin skill descriptions and parameter metadata', () => {
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, description: 'x'.repeat(4001) }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, parameters: {
      host: { type: 'string', description: 'x'.repeat(501) },
    } }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ skills: [{ ...skill, parameters: Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`p${index}`, { type: 'string', description: 'ok' }]),
    ) }] }))).toThrow();
  });

  it('rejects prototype-sensitive plugin parameter names', () => {
    const raw = { schemaVersion: 1, manifest: JSON.parse(JSON.stringify(manifest())) };
    raw.manifest.skills[0].parameters = JSON.parse('{"__proto__":{"type":"string","description":"bad"}}');
    expect(() => pluginBundleSchema.parse(raw)).toThrow();
  });

  it('accepts an MCP server with environment-backed headers', () => {
    const parsed = pluginManifestSchema.parse(manifest({
      permissions: ['mcp'],
      skills: [],
      mcpServers: [{
        id: 'search', name: 'Search', endpoint: 'https://mcp.example.test/rpc',
        headers: { Authorization: 'Bearer ${MCP_TOKEN}' }, timeoutMs: 5000,
      }],
    }));
    expect(parsed.mcpServers[0]?.headers.Authorization).toBe('Bearer ${MCP_TOKEN}');
  });

  it('rejects non-HTTPS MCP endpoints and header injection', () => {
    const server = { id: 'search', name: 'Search', endpoint: 'https://mcp.example.test/rpc', headers: {} };
    expect(() => pluginManifestSchema.parse(manifest({ permissions: ['mcp'], skills: [], mcpServers: [{ ...server, endpoint: 'http://mcp.example.test/rpc' }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ permissions: ['mcp'], skills: [], mcpServers: [{ ...server, endpoint: 'https://user:pass@mcp.example.test/rpc' }] }))).toThrow();
    expect(() => pluginManifestSchema.parse(manifest({ permissions: ['mcp'], skills: [], mcpServers: [{ ...server, headers: { Authorization: 'bad\r\nvalue' } }] }))).toThrow();
  });
});

describe('plugin market schema', () => {
  it('accepts a signed index entry and resolves package metadata', () => {
    const parsed = marketIndexSchema.parse({
      schemaVersion: 1,
      plugins: [{
        id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0', description: 'A demo plugin',
        author: 'tests', kinds: ['skill'], permissions: ['skill'],
        packageUrl: './packages/demo-plugin.json', sha256: 'a'.repeat(64), sizeBytes: 1234,
      }],
    });
    expect(parsed.plugins[0]).toMatchObject({ id: 'demo-plugin', packageUrl: './packages/demo-plugin.json', sizeBytes: 1234 });
  });

  it('rejects duplicate plugin ids in a market index', () => {
    const entry = {
      id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0', description: 'A demo plugin',
      kinds: ['skill'], permissions: ['skill'], packageUrl: './packages/demo-plugin.json',
      sha256: 'a'.repeat(64), sizeBytes: 1234,
    };
    expect(() => marketIndexSchema.parse({ schemaVersion: 1, plugins: [entry, { ...entry, packageUrl: './packages/other.json' }] })).toThrow();
  });

  it('rejects unsafe package URLs, weak hashes and oversized packages', () => {
    const entry = {
      id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0', description: 'A demo plugin',
      kinds: ['skill'], permissions: ['skill'], packageUrl: 'https://example.test/plugin.json',
      sha256: 'a'.repeat(64), sizeBytes: 1234,
    };
    for (const override of [
      { packageUrl: 'file:///etc/passwd' }, { packageUrl: 'javascript:alert(1)' },
      { packageUrl: 'https://user:pass@example.test/plugin.json' },
      { sha256: 'a'.repeat(63) }, { sizeBytes: 3 * 1024 * 1024 },
    ]) {
      expect(() => marketIndexSchema.parse({ schemaVersion: 1, plugins: [{ ...entry, ...override }] })).toThrow();
    }
  });
});

describe('installed plugin state schema', () => {
  it('accepts enabled and disabled records and rejects unknown fields', () => {
    const state = { schemaVersion: 1 as const, plugins: [{
      id: 'demo-plugin', version: '1.0.0', enabled: true, installedAt: 123, bundleSha256: 'a'.repeat(64),
    }] };
    expect(installedStateSchema.parse(state).plugins[0]?.enabled).toBe(true);
    const identified = { ...state, plugins: [{ ...state.plugins[0], installationId: '123e4567-e89b-42d3-a456-426614174000' }] };
    expect(installedStateSchema.parse(identified).plugins[0]?.installationId).toBe('123e4567-e89b-42d3-a456-426614174000');
    expect(() => installedStateSchema.parse({ ...state, plugins: [{ ...state.plugins[0], installationId: 'not-a-uuid' }] })).toThrow();
    expect(() => installedStateSchema.parse({ ...state, plugins: [{ ...state.plugins[0], path: '/tmp/x' }] })).toThrow();
  });
});
