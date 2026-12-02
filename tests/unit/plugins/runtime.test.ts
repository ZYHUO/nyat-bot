import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disposeInstalledPluginTools, loadInstalledPluginTools } from '../../../src/plugins/runtime.js';
import { PluginStore } from '../../../src/plugins/store.js';
import type { McpTransport } from '../../../src/plugins/mcp-client.js';
import type { PluginBundle } from '../../../src/plugins/schema.js';

const fetchUrlPinned = vi.hoisted(() => vi.fn(async () => ({ statusCode: 200, body: '{"ok":true}', headers: {}, finalUrl: 'https://example.test/ping' })));
vi.mock('../../../src/pipeline/tools/ssrf.js', () => ({ fetchUrlPinned, assertUrlSsrfSafe: vi.fn() }));
vi.mock('../../../src/env.js', () => ({ env: () => ({
  PLUGIN_MCP_ALLOWED_ENV: ['allowed-mcp:demo:MCP_TOKEN'], BOT_TOKEN: 'secret-bot-token',
}) }));

const skillBundle: PluginBundle = {
  schemaVersion: 1,
  manifest: {
    schemaVersion: 1, id: 'skill-plugin', name: 'Skill Plugin', version: '1.0.0', description: 'Skill demo',
    permissions: ['skill'], mcpServers: [],
    skills: [{ name: 'PLUGIN_PING', description: 'Plugin ping', parameters: {}, trusted: false,
      execute: { type: 'http', url: 'https://example.test/ping', method: 'GET' } }],
  },
};

const mcpBundle: PluginBundle = {
  schemaVersion: 1,
  manifest: {
    schemaVersion: 1, id: 'mcp-plugin', name: 'MCP Plugin', version: '1.0.0', description: 'MCP demo',
    permissions: ['mcp'], skills: [],
    mcpServers: [{ id: 'demo', name: 'Demo MCP', endpoint: 'https://mcp.example.test/rpc', headers: {}, timeoutMs: 5000 }],
  },
};

function mcpTransport(toolNames = ['echo']): McpTransport {
  return async (_url, _headers, body) => {
    const request = JSON.parse(body) as { id?: number; method: string };
    if (request.method === 'initialize') return { statusCode: 200, contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) };
    if (request.method === 'notifications/initialized') return { statusCode: 202, contentType: 'application/json', body: '' };
    if (request.method === 'tools/list') return { statusCode: 200, contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: toolNames.map(name => ({ name, description: name, inputSchema: { type: 'object' } })) } }) };
    return { statusCode: 200, contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: 'pong' }] } }) };
  };
}

let root: string;
let store: PluginStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nyat-plugin-runtime-'));
  store = new PluginStore(root);
  process.env.MCP_TOKEN = 'token-value';
});
afterEach(async () => {
  await disposeInstalledPluginTools();
  delete process.env.MCP_TOKEN;
  await rm(root, { recursive: true, force: true });
});

async function install(bundle: PluginBundle): Promise<void> {
  await store.install(bundle);
}

describe('installed plugin runtime', () => {
  it('loads enabled skill plugins as AI SDK tools', async () => {
    await install(skillBundle);
    const tools = await loadInstalledPluginTools({ store });
    expect(Object.keys(tools)).toEqual(['PLUGIN_PING']);
    expect(tools.PLUGIN_PING?.tool.description).toBe('Plugin ping');
  });

  it('revokes captured skill tools when the plugin set is disposed', async () => {
    await install(skillBundle);
    const tools = await loadInstalledPluginTools({ store });
    const execute = tools.PLUGIN_PING!.tool.execute!;
    await disposeInstalledPluginTools();
    await expect(execute({} as never, { toolCallId: 'revoked', messages: [] })).rejects.toThrow('plugin_tool_revoked');
  });

  it('revokes the previous captured tool set when a replacement loads', async () => {
    await install(skillBundle);
    const first = await loadInstalledPluginTools({ store });
    const execute = first.PLUGIN_PING!.tool.execute!;
    const second = await loadInstalledPluginTools({ store });
    expect(Object.keys(second)).toEqual(['PLUGIN_PING']);
    await expect(execute({} as never, { toolCallId: 'old', messages: [] })).rejects.toThrow('plugin_tool_revoked');
  });

  it('closes MCP sessions and revokes captured tools when the plugin set is disposed', async () => {
    await install(mcpBundle);
    const transport = vi.fn(async (_url: string, _headers: Record<string, string>, body: string) => {
      const request = JSON.parse(body) as { id?: number; method: string };
      if (request.method === 'initialize') return { statusCode: 200, contentType: 'application/json',
        headers: { 'mcp-session-id': 'session-runtime' },
        body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) };
      if (request.method === 'notifications/initialized') return { statusCode: 202, contentType: 'application/json', body: '' };
      if (request.method === 'tools/list') return { statusCode: 200, contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } }) };
      return { statusCode: 200, contentType: 'application/json', body: '' };
    });
    const closeTransport = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport, mcpCloseTransport: closeTransport });
    const execute = tools.MCP_MCP_PLUGIN_DEMO_ECHO!.tool.execute!;
    await disposeInstalledPluginTools();
    expect(closeTransport).toHaveBeenCalledWith('https://mcp.example.test/rpc', expect.objectContaining({ 'Mcp-Session-Id': 'session-runtime' }), '', 5000);
    await expect(execute({} as never, { toolCallId: 'revoked', messages: [] })).rejects.toThrow('plugin_tool_revoked');
  });

  it('closes an in-flight MCP load when disposal wins and returns no usable tools', async () => {
    await install(mcpBundle);
    let markListStarted!: () => void;
    const listStarted = new Promise<void>(resolve => { markListStarted = resolve; });
    const transport: McpTransport = vi.fn(async (_url, _headers, body, _timeoutMs, signal) => {
      const request = JSON.parse(body) as { id?: number; method: string };
      if (request.method === 'initialize') return { statusCode: 200, contentType: 'application/json',
        headers: { 'mcp-session-id': 'session-inflight' },
        body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) };
      if (request.method === 'notifications/initialized') return { statusCode: 202, contentType: 'application/json', body: '' };
      if (request.method === 'tools/list') {
        markListStarted();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('transport_aborted')), { once: true });
        });
      }
      return { statusCode: 202, contentType: 'application/json', body: '' };
    });
    const closeTransport = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const loading = loadInstalledPluginTools({ store, mcpTransport: transport, mcpCloseTransport: closeTransport });
    await listStarted;
    await disposeInstalledPluginTools();
    await expect(loading).resolves.toEqual({});
    expect(closeTransport).toHaveBeenCalledWith('https://mcp.example.test/rpc', expect.objectContaining({ 'Mcp-Session-Id': 'session-inflight' }), '', 5000);
  });

  it('revalidates shared store state before captured skill execution', async () => {
    await install(skillBundle);
    const tools = await loadInstalledPluginTools({ store });
    const execute = tools.PLUGIN_PING!.tool.execute!;
    const other = new PluginStore(root);
    await other.setEnabled('skill-plugin', false);
    await expect(execute({} as never, { toolCallId: 'stale', messages: [] })).rejects.toThrow('plugin_tool_revoked');
    expect(fetchUrlPinned).not.toHaveBeenCalled();
  });

  it('rechecks revocation after asynchronous shared-state validation', async () => {
    await install(skillBundle);
    const tools = await loadInstalledPluginTools({ store });
    const execute = tools.PLUGIN_PING!.tool.execute!;
    let releaseCheck!: (value: boolean) => void;
    const check = new Promise<boolean>(resolve => { releaseCheck = resolve; });
    const isCurrent = vi.spyOn(store, 'isCurrent').mockImplementation(() => check);
    const pending = execute({} as never, { toolCallId: 'race', messages: [] });
    await vi.waitFor(() => expect(isCurrent).toHaveBeenCalledOnce());
    await disposeInstalledPluginTools();
    releaseCheck(true);
    await expect(pending).rejects.toThrow('plugin_tool_revoked');
    expect(fetchUrlPinned).not.toHaveBeenCalled();
  });

  it('revalidates shared store state before captured MCP execution and closes the session', async () => {
    await install(mcpBundle);
    const baseTransport = mcpTransport();
    const transport = vi.fn(async (...args: Parameters<McpTransport>): Promise<Awaited<ReturnType<McpTransport>>> => {
      const result = await baseTransport(...args);
      const request = JSON.parse(args[2]) as { method: string };
      return request.method === 'initialize' ? { ...result, headers: { 'mcp-session-id': 'stale-session' } } : result;
    });
    const closeTransport = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport, mcpCloseTransport: closeTransport });
    const execute = tools.MCP_MCP_PLUGIN_DEMO_ECHO!.tool.execute!;
    const other = new PluginStore(root);
    await other.setEnabled('mcp-plugin', false);
    await expect(execute({} as never, { toolCallId: 'stale', messages: [] })).rejects.toThrow('plugin_tool_revoked');
    expect(transport.mock.calls.map(call => (JSON.parse(call[2]) as { method: string }).method)).not.toContain('tools/call');
    expect(closeTransport).toHaveBeenCalledOnce();
  });

  it('caps aggregate plugin skill tools and description characters', async () => {
    const makeBundle = (id: string, prefix: string): PluginBundle => ({
      ...skillBundle,
      manifest: {
        ...skillBundle.manifest,
        id,
        skills: Array.from({ length: 32 }, (_, index) => ({
          name: `${prefix}_${index}`,
          description: 'x'.repeat(4000),
          parameters: {},
          trusted: false,
          execute: { type: 'http', url: 'https://example.test/ping', method: 'GET' },
        })),
      },
    });
    await install(makeBundle('many-skills-a', 'MANY_SKILLS_A'));
    await install(makeBundle('many-skills-b', 'MANY_SKILLS_B'));
    const tools = await loadInstalledPluginTools({ store });
    expect(Object.keys(tools).length).toBeLessThan(64);
    expect(Object.values(tools).reduce((total, entry) => total + (entry.tool.description?.length ?? 0), 0)).toBeLessThanOrEqual(200_000);
  });

  it('omits disabled plugins', async () => {
    await install(skillBundle);
    await store.setEnabled('skill-plugin', false);
    expect(await loadInstalledPluginTools({ store })).toEqual({});
  });

  it('namespaces MCP tools and executes them through JSON-RPC', async () => {
    await install(mcpBundle);
    const transport = vi.fn(mcpTransport());
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(Object.keys(tools)).toEqual(['MCP_MCP_PLUGIN_DEMO_ECHO']);
    const result = await tools.MCP_MCP_PLUGIN_DEMO_ECHO?.tool.execute?.({ text: 'ping' } as never, { toolCallId: 'test', messages: [] });
    expect(result).toEqual({ content: [{ type: 'text', text: 'pong' }] });
    expect(transport.mock.calls.some(call => (JSON.parse(call[2]) as { method: string }).method === 'tools/call')).toBe(true);
  });

  it('keeps MCP tools callable after the preload deadline', async () => {
    await install(mcpBundle);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: mcpTransport() });
    const future = Date.now() + 31_000;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(future);
      const result = await tools.MCP_MCP_PLUGIN_DEMO_ECHO?.tool.execute?.({ text: 'ping' } as never, { toolCallId: 'late', messages: [] });
      expect(result).toEqual({ content: [{ type: 'text', text: 'pong' }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters MCP tools through allowedTools before exposing them to the model', async () => {
    const restricted = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'restricted-mcp', mcpServers: [{
      ...mcpBundle.manifest.mcpServers[0]!, allowedTools: ['echo'],
    }] } };
    await install(restricted);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: mcpTransport(['echo', 'admin']) });
    expect(Object.keys(tools)).toEqual(['MCP_RESTRICTED_MCP_DEMO_ECHO']);
  });

  it('resolves only allowlisted environment placeholders and refuses arbitrary secrets', async () => {
    const allowed = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'allowed-mcp', mcpServers: [{
      ...mcpBundle.manifest.mcpServers[0]!, headers: { Authorization: 'Bearer ${MCP_TOKEN}' },
    }] } };
    await install(allowed);
    const transport = vi.fn(mcpTransport());
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(Object.keys(tools)).toEqual(['MCP_ALLOWED_MCP_DEMO_ECHO']);
    expect(transport.mock.calls[0]?.[1].Authorization).toBe('Bearer token-value');

    const secret = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'secret-mcp', mcpServers: [{
      ...mcpBundle.manifest.mcpServers[0]!, headers: { Authorization: 'Bearer ${BOT_TOKEN}' },
    }] } };
    await install(secret);
    transport.mockClear();
    const blocked = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(Object.keys(blocked)).toEqual(['MCP_ALLOWED_MCP_DEMO_ECHO']);
    expect(transport).toHaveBeenCalledTimes(3); // only the allowed server re-initialized/listed
    expect(JSON.stringify(transport.mock.calls)).not.toContain('secret-bot-token');
  });

  it('rejects unsupported environment placeholders before any MCP request', async () => {
    const invalid = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'invalid-env-mcp', mcpServers: [{
      ...mcpBundle.manifest.mcpServers[0]!, headers: { Authorization: 'Bearer ${mixedCaseToken}' },
    }] } };
    await install(invalid);
    const transport = vi.fn(mcpTransport());
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(tools).toEqual({});
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects environment placeholders in MCP endpoints before transport', async () => {
    for (const [index, placeholder] of ['TOKEN', 'mixedCaseToken', '1TOKEN', '_TOKEN', '', 'BAD-NAME'].entries()) {
      const invalid = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'invalid-endpoint-' + index, mcpServers: [{
        ...mcpBundle.manifest.mcpServers[0]!, endpoint: 'https://example.com/${' + placeholder + '}',
      }] } };
      await install(invalid);
    }
    const transport = vi.fn(mcpTransport());
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(tools).toEqual({});
    expect(transport).not.toHaveBeenCalled();
  });

  it('does not silently drop MCP tools when normalized names collide', async () => {
    const first = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'foo', mcpServers: [{ ...mcpBundle.manifest.mcpServers[0]!, id: 'bar-baz' }] } };
    const second = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'foo-bar', mcpServers: [{ ...mcpBundle.manifest.mcpServers[0]!, id: 'baz' }] } };
    await install(first);
    await install(second);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: mcpTransport(['qux']) });
    expect(Object.keys(tools)).toHaveLength(2);
  });

  it('caps aggregate MCP tools across all servers and plugins', async () => {
    const many = { ...mcpBundle, manifest: { ...mcpBundle.manifest, id: 'many-mcp', mcpServers: Array.from({ length: 16 }, (_, index) => ({
      ...mcpBundle.manifest.mcpServers[0]!, id: `server-${index}`,
    })) } };
    await install(many);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: mcpTransport(Array.from({ length: 20 }, (_, index) => `tool-${index}`)) });
    expect(Object.keys(tools)).toHaveLength(256);
  });

  it('caps aggregate MCP description characters', async () => {
    const transport: McpTransport = async (_url, _headers, body) => {
      const request = JSON.parse(body) as { id?: number; method: string };
      if (request.method === 'initialize') return { statusCode: 200, contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) };
      if (request.method === 'notifications/initialized') return { statusCode: 202, contentType: 'application/json', body: '' };
      return { statusCode: 200, contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
        tools: Array.from({ length: 200 }, (_, index) => ({ name: `tool-${index}`, description: 'x'.repeat(2000), inputSchema: { type: 'object' } })),
      } }) };
    };
    await install(mcpBundle);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: transport });
    expect(Object.keys(tools).length).toBeLessThan(200);
    expect(Object.values(tools).reduce((total, entry) => total + (entry.tool.description?.length ?? 0), 0)).toBeLessThanOrEqual(200_000);
  });

  it('enforces an overall MCP load deadline', async () => {
    await install(mcpBundle);
    const listed = await store.list();
    vi.useFakeTimers();
    try {
      const pending = loadInstalledPluginTools({ store: { list: async () => listed } as typeof store, mcpTransport: async () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates corrupt installed state so the revision listener can retry', async () => {
    await writeFile(join(root, 'installed.json'), '{broken', 'utf8');
    await expect(loadInstalledPluginTools({ store })).rejects.toThrow();
  });

  it('fails soft for one broken MCP server while keeping skill plugins available', async () => {
    await install(skillBundle);
    await install(mcpBundle);
    const tools = await loadInstalledPluginTools({ store, mcpTransport: async () => ({ statusCode: 502, contentType: 'text/plain', body: 'down' }) });
    expect(Object.keys(tools)).toEqual(['PLUGIN_PING']);
  });
});
