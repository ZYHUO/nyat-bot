import { describe, expect, it, vi } from 'vitest';
import { McpClient, type McpTransportResponse } from '../../../src/plugins/mcp-client.js';
import type { McpServerDefinition } from '../../../src/plugins/schema.js';

const server: McpServerDefinition = {
  id: 'demo', name: 'Demo MCP', endpoint: 'https://mcp.example.test/rpc',
  headers: { Authorization: 'Bearer synthetic' }, timeoutMs: 5000,
};

function json(value: unknown, statusCode = 200): McpTransportResponse {
  return { statusCode, contentType: 'application/json', body: JSON.stringify(value) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function transport(handler: (body: Record<string, unknown>) => McpTransportResponse | Promise<McpTransportResponse>) {
  return vi.fn(async (_url: string, _headers: Record<string, string>, body: string) => handler(JSON.parse(body) as Record<string, unknown>));
}

describe('MCP JSON-RPC client', () => {
  it('initializes, announces readiness and lists tools', async () => {
    const request = transport(body => body.method === 'initialize'
      ? { ...json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } } }), headers: { 'mcp-session-id': 'session-123' } }
      : body.method === 'tools/list'
        ? json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }] } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    await client.initialize();
    expect(await client.listTools()).toEqual([{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }]);
    expect(request.mock.calls.map(call => (JSON.parse(call[2]) as { method: string }).method))
      .toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(request.mock.calls[2]?.[1]['Mcp-Session-Id']).toBe('session-123');
    expect(request.mock.calls[2]?.[1]['MCP-Protocol-Version']).toBe('2025-03-26');
  });

  it('terminates a session with DELETE and rejects later calls', async () => {
    const request = transport(body => body.method === 'initialize'
      ? { ...json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }), headers: { 'mcp-session-id': 'session-123' } }
      : { statusCode: 202, contentType: 'application/json', body: '' });
    const close = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const client = new McpClient(server, request, request, close);
    await client.initialize();
    await client.close();
    expect(close).toHaveBeenCalledWith(server.endpoint, expect.objectContaining({ 'Mcp-Session-Id': 'session-123' }), '', server.timeoutMs);
    await expect(client.callTool('echo', {})).rejects.toThrow('mcp_client_closed');
  });

  it('closes a session that arrives after close was requested', async () => {
    let resolveInitialize!: (value: McpTransportResponse) => void;
    const initializeResponse = new Promise<McpTransportResponse>(resolve => { resolveInitialize = resolve; });
    const request = vi.fn((_url: string, _headers: Record<string, string>, body: string) => {
      const parsed = JSON.parse(body) as { method: string };
      if (parsed.method === 'initialize') return initializeResponse;
      return Promise.resolve({ statusCode: 202, contentType: 'application/json', body: '' });
    });
    const close = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const client = new McpClient(server, request, request, close);
    const initialization = client.initialize();
    void initialization.catch(() => {});
    const closing = client.close();
    resolveInitialize({ statusCode: 200, contentType: 'application/json', headers: { 'mcp-session-id': 'late-session' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) });
    await closing;
    await expect(initialization).rejects.toThrow('mcp_client_closed');
    expect(close).toHaveBeenCalledWith(server.endpoint, expect.objectContaining({ 'Mcp-Session-Id': 'late-session' }), '', server.timeoutMs);
  });

  it('does not send the initialized notification after close wins the race', async () => {
    const initializeResponse = deferred<McpTransportResponse>();
    const request = vi.fn((_url: string, _headers: Record<string, string>, body: string) => {
      const parsed = JSON.parse(body) as { id?: number; method: string };
      if (parsed.method === 'initialize') return initializeResponse.promise;
      return Promise.resolve({ statusCode: 202, contentType: 'application/json', body: '' });
    });
    const close = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
    const client = new McpClient(server, request, request, close);
    const initialization = client.initialize();
    void initialization.catch(() => {});
    void initializeResponse.promise.then(() => { void client.close(); });
    initializeResponse.resolve({ statusCode: 200, contentType: 'application/json', headers: { 'mcp-session-id': 'race-session' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) });
    await expect(initialization).rejects.toThrow('mcp_client_closed');
    expect(request.mock.calls.map(call => (JSON.parse(call[2]) as { method: string }).method)).toEqual(['initialize']);
    expect(close).toHaveBeenCalledWith(server.endpoint, expect.objectContaining({ 'Mcp-Session-Id': 'race-session' }), '', server.timeoutMs);
  });

  it('waits for a late session DELETE before close resolves', async () => {
    const initializeResponse = deferred<McpTransportResponse>();
    const closeResponse = deferred<McpTransportResponse>();
    const request = vi.fn(() => initializeResponse.promise);
    const close = vi.fn(() => closeResponse.promise);
    const client = new McpClient(server, request, request, close);
    const initialization = client.initialize();
    void initialization.catch(() => {});
    let closeSettled = false;
    const closing = client.close().then(() => { closeSettled = true; });
    initializeResponse.resolve({ statusCode: 200, contentType: 'application/json', headers: { 'mcp-session-id': 'wait-session' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(closeSettled).toBe(false);
    closeResponse.resolve({ statusCode: 200, contentType: 'application/json', body: '' });
    await closing;
    await expect(initialization).rejects.toThrow('mcp_client_closed');
  });

  it('bounds close and aborts an initialize transport that never settles', async () => {
    vi.useFakeTimers();
    try {
      let transportSignal: AbortSignal | undefined;
      const request = vi.fn((_url: string, _headers: Record<string, string>, _body: string, _timeoutMs: number, signal?: AbortSignal) => {
        transportSignal = signal;
        return new Promise<McpTransportResponse>(() => {});
      });
      const client = new McpClient(server, request);
      void client.initialize().catch(() => {});
      const closing = client.close();
      expect(transportSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(2100);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a session learned after the close drain deadline', async () => {
    vi.useFakeTimers();
    try {
      const initializeResponse = deferred<McpTransportResponse>();
      const request = vi.fn(() => initializeResponse.promise);
      const close = vi.fn(async () => ({ statusCode: 200, contentType: 'application/json', body: '' }));
      const client = new McpClient(server, request, request, close);
      const initialization = client.initialize();
      void initialization.catch(() => {});
      const closing = client.close();
      await vi.advanceTimersByTimeAsync(2100);
      await closing;
      expect(close).not.toHaveBeenCalled();
      initializeResponse.resolve({ statusCode: 200, contentType: 'application/json', headers: { 'mcp-session-id': 'after-drain-session' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) });
      await expect(initialization).rejects.toThrow('mcp_client_closed');
      expect(close).toHaveBeenCalledWith(server.endpoint, expect.objectContaining({ 'Mcp-Session-Id': 'after-drain-session' }), '', server.timeoutMs);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed late session DELETE and keeps the terminal client error', async () => {
    const initializeResponse = deferred<McpTransportResponse>();
    const request = vi.fn(() => initializeResponse.promise);
    let attempts = 0;
    const close = vi.fn(async () => ({ statusCode: ++attempts === 1 ? 503 : 200, contentType: 'application/json', body: '' }));
    const client = new McpClient(server, request, request, close);
    const initialization = client.initialize();
    void initialization.catch(() => {});
    const closing = client.close();
    initializeResponse.resolve({ statusCode: 200, contentType: 'application/json', headers: { 'mcp-session-id': 'retry-session' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }) });
    await expect(closing).resolves.toBeUndefined();
    await expect(initialization).rejects.toThrow('mcp_client_closed');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('allows close to retry after persistent DELETE failure', async () => {
    const request = transport(body => body.method === 'initialize'
      ? { ...json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }), headers: { 'mcp-session-id': 'persistent-session' } }
      : { statusCode: 202, contentType: 'application/json', body: '' });
    const close = vi.fn(async () => ({ statusCode: 503, contentType: 'application/json', body: '' }));
    const client = new McpClient(server, request, request, close);
    await client.initialize();
    await expect(client.close()).rejects.toThrow('mcp_close_http_503');
    expect(close).toHaveBeenCalledTimes(3);
    close.mockResolvedValue({ statusCode: 200, contentType: 'application/json', body: '' });
    await expect(client.close()).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(4);
  });

  it('rejects JSON-RPC responses whose id does not match the request', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/list'
        ? json({ jsonrpc: '2.0', id: 999, result: { tools: [] } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    await expect(client.listTools()).rejects.toThrow('mcp_response_id_mismatch');
  });

  it('follows tools/list pagination until nextCursor is absent', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/list'
        ? json({ jsonrpc: '2.0', id: body.id, result: (body.params as { cursor?: string } | undefined)?.cursor === 'next'
          ? { tools: [{ name: 'second', inputSchema: { type: 'object' } }] }
          : { tools: [{ name: 'first', inputSchema: { type: 'object' } }], nextCursor: 'next' } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    expect((await client.listTools()).map(value => value.name)).toEqual(['first', 'second']);
    const lists = request.mock.calls.map(call => JSON.parse(call[2]) as { method: string; params?: { cursor?: string } })
      .filter(value => value.method === 'tools/list');
    expect(lists.map(value => value.params?.cursor)).toEqual([undefined, 'next']);
  });

  it('parses streamable HTTP SSE responses, including multi-line data events', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : { statusCode: 200, contentType: 'text/event-stream',
        body: `event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":${body.id},"result":{"tools":[]}}\n\n` });
    const client = new McpClient(server, request);
    expect(await client.listTools()).toEqual([]);
  });

  it('calls a tool with validated arguments and returns MCP content', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/call'
        ? json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    expect(await client.callTool('echo', { text: 'ping' })).toEqual({ content: [{ type: 'text', text: 'pong' }] });
    const call = request.mock.calls.map(call => JSON.parse(call[2]) as { method: string; params?: unknown })
      .find(value => value.method === 'tools/call');
    expect(call?.params).toEqual({ name: 'echo', arguments: { text: 'ping' } });
  });

  it('accepts standard MCP tool annotations and mixed-case SSE media types', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/list'
        ? { statusCode: 200, contentType: 'Text/Event-Stream', body: `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] } })}\n\n` }
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    expect(await client.listTools()).toEqual([{ name: 'echo', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }]);
  });

  it('rejects unsupported MCP protocol versions', async () => {
    const request = transport(body => json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2099-01-01', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }));
    const client = new McpClient(server, request);
    await expect(client.initialize()).rejects.toThrow('mcp_protocol_unsupported');
  });

  it('caps aggregate listed tools before runtime allowlist filtering', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/list'
        ? json({ jsonrpc: '2.0', id: body.id, result: { tools: Array.from({ length: 300 }, (_, index) => ({ name: `tool-${index}`, inputSchema: { type: 'object' } })) } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    await expect(client.listTools()).rejects.toThrow('mcp_tools_limit');
  });

  it('caps cumulative raw tool schema bytes across pagination', async () => {
    const huge = 'x'.repeat(1_100_000);
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : body.method === 'tools/list'
        ? json({ jsonrpc: '2.0', id: body.id, result: {
          tools: [{ name: (body.params as { cursor?: string } | undefined)?.cursor ? 'second' : 'first', inputSchema: { type: 'object', description: huge } }],
          ...((body.params as { cursor?: string } | undefined)?.cursor ? {} : { nextCursor: 'next' }),
        } })
        : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    await expect(client.listTools()).rejects.toThrow('mcp_tools_bytes_limit');
  });

  it('rejects truncated transport responses before parsing', async () => {
    const server: McpServerDefinition = { id: 'demo', endpoint: 'https://mcp.example.test/mcp' };
    const request = transport(body => body.method === 'initialize'
      ? { ...json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } }), truncated: true }
      : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient(server, request);
    await expect(client.initialize()).rejects.toThrow('mcp_response_truncated');
  });

  it('rejects HTTP and JSON-RPC failures without exposing transport bodies', async () => {
    const http = new McpClient(server, async () => ({ statusCode: 502, contentType: 'text/plain', body: 'secret upstream' }));
    await expect(http.initialize()).rejects.toThrow('mcp_http_502');
    const rpc = new McpClient(server, async (_url, _headers, body) => json({ jsonrpc: '2.0', id: JSON.parse(body).id,
      error: { code: -32603, message: 'secret internal detail' } }));
    await expect(rpc.initialize()).rejects.toThrow('mcp_rpc_error_-32603');
  });

  it('enforces the allowlist before a tool call reaches the server', async () => {
    const request = transport(body => body.method === 'initialize'
      ? json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'demo', version: '1' } } })
      : { statusCode: 202, contentType: 'application/json', body: '' });
    const client = new McpClient({ ...server, allowedTools: ['echo'] }, request);
    await expect(client.callTool('admin', {})).rejects.toThrow('mcp_tool_not_allowed');
    expect(request.mock.calls.some(call => (JSON.parse(call[2]) as { method: string }).method === 'tools/call')).toBe(false);
  });
});
