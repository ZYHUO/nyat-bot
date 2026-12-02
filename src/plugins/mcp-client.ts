import { z } from 'zod';
import { fetchUrlPinned } from '../pipeline/tools/ssrf.js';
import type { McpServerDefinition } from './schema.js';

export interface McpTransportResponse {
  statusCode: number;
  contentType: string;
  body: string;
  headers?: Record<string, string>;
  truncated?: boolean;
}

export type McpTransport = (
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<McpTransportResponse>;

function pinnedTransport(method: 'POST' | 'DELETE'): McpTransport {
  return async (url, headers, body, timeoutMs, signal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const result = await fetchUrlPinned(url, {
      method, headers, body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, timeoutMs, maxBytes: 2 * 1024 * 1024,
      followRedirects: false,
    });
    const contentType = result.headers['content-type'];
    const normalizedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(result.headers)) {
      if (typeof value === 'string') normalizedHeaders[key.toLowerCase()] = value;
    }
    return { statusCode: result.statusCode, contentType: typeof contentType === 'string' ? contentType : '', body: result.body, headers: normalizedHeaders, truncated: result.truncated };
  };
}

export const defaultMcpTransport: McpTransport = pinnedTransport('POST');
export const defaultMcpCloseTransport: McpTransport = pinnedTransport('DELETE');

const MAX_MCP_TOOLS = 256;
const MAX_MCP_TOOL_BYTES = 2 * 1024 * 1024;
const MCP_CLOSE_DRAIN_TIMEOUT_MS = 2000;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const mcpToolSchema = z.object({
  name: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/),
  description: z.string().max(2000).optional(),
  inputSchema: z.record(z.unknown()).default({}),
}).passthrough();

export type McpToolDefinition = z.infer<typeof mcpToolSchema>;

function parseResponseBody(contentType: string, body: string): unknown {
  if (contentType.toLowerCase().includes('text/event-stream')) {
    const events = body.split(/\r?\n\r?\n/);
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      try {
        const value = JSON.parse(data) as unknown;
        if (value && typeof value === 'object' && ('result' in value || 'error' in value)) return value;
      } catch { /* Ignore keep-alives and malformed unrelated events. */ }
    }
    throw new Error('mcp_invalid_sse');
  }
  return JSON.parse(body) as unknown;
}

export class McpClient {
  private nextId = 1;
  private initialization: Promise<void> | null = null;
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private closeHeaders: Record<string, string> | null = null;
  private sessionClosePromise: Promise<void> | null = null;
  private readonly closeController = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly server: McpServerDefinition,
    private readonly transport: McpTransport = defaultMcpTransport,
    private readonly callTransport: McpTransport = transport,
    private readonly closeTransport: McpTransport = defaultMcpCloseTransport,
  ) {}

  async initialize(): Promise<void> {
    if (this.closed) throw new Error('mcp_client_closed');
    if (!this.initialization) {
      this.initialization = this.initializeOnce().catch(error => {
        this.initialization = null;
        throw error;
      });
    }
    return this.initialization;
  }

  private async initializeOnce(): Promise<void> {
    const response = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'nyatbot', version: '1.0.0' },
    });
    if (!response || typeof response !== 'object' || !('result' in response)) throw new Error('mcp_initialize_invalid');
    const result = response.result as { protocolVersion?: unknown };
    if (typeof result.protocolVersion !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.has(result.protocolVersion)) {
      throw new Error('mcp_protocol_unsupported');
    }
    this.protocolVersion = result.protocolVersion;
    await this.notify('notifications/initialized');
    if (this.closed) throw new Error('mcp_client_closed');
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closeController.abort();
    this.closeHeaders ??= this.headers();
    this.server.headers = {};
    const closing = this.performClose();
    this.closePromise = closing;
    try { await closing; }
    catch (error) {
      if (this.closePromise === closing) this.closePromise = null;
      throw error;
    }
  }

  private async performClose(): Promise<void> {
    const drain = Promise.allSettled([this.initialization ?? Promise.resolve(), ...this.pending]);
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, MCP_CLOSE_DRAIN_TIMEOUT_MS);
      void drain.finally(() => { clearTimeout(timer); resolve(); });
    });
    const sessionId = this.sessionId;
    if (!sessionId) {
      if (this.pending.size === 0) {
        this.sessionId = null;
        this.closeHeaders = null;
      }
      return;
    }
    await this.ensureSessionClosed(sessionId);
  }

  private async ensureSessionClosed(sessionId: string): Promise<void> {
    if (this.sessionClosePromise) return this.sessionClosePromise;
    const headers = this.closeHeaders ?? this.headers();
    const closing = (async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.closeSession(sessionId, headers);
          if (this.sessionId === sessionId) this.sessionId = null;
          this.closeHeaders = null;
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    })();
    this.sessionClosePromise = closing;
    try { await closing; }
    finally { if (this.sessionClosePromise === closing) this.sessionClosePromise = null; }
  }

  private async closeSession(sessionId: string, headers: Record<string, string>): Promise<void> {
    const result = await this.closeTransport(this.server.endpoint, { ...headers, 'Mcp-Session-Id': sessionId }, '', this.server.timeoutMs);
    if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`mcp_close_http_${result.statusCode}`);
    if (result.truncated) throw new Error('mcp_response_truncated');
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.initialize();
    const tools: McpToolDefinition[] = [];
    let toolBytes = 0;
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const response = await this.request('tools/list', cursor ? { cursor } : {});
      if (!response || typeof response !== 'object' || !('result' in response)) throw new Error('mcp_tools_invalid');
      const result = response.result as { tools?: unknown; nextCursor?: unknown };
      if (!Array.isArray(result.tools)) throw new Error('mcp_tools_invalid');
      for (const raw of result.tools) {
        toolBytes += Buffer.byteLength(JSON.stringify(raw) ?? '', 'utf8');
        if (toolBytes > MAX_MCP_TOOL_BYTES) throw new Error('mcp_tools_bytes_limit');
        tools.push(mcpToolSchema.parse(raw));
      }
      if (tools.length > MAX_MCP_TOOLS) throw new Error('mcp_tools_limit');
      if (result.nextCursor === undefined || result.nextCursor === null) return tools;
      if (typeof result.nextCursor !== 'string' || !result.nextCursor) throw new Error('mcp_tools_invalid');
      cursor = result.nextCursor;
    }
    throw new Error('mcp_tools_pagination_limit');
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();
    if (this.server.allowedTools && !this.server.allowedTools.includes(name)) throw new Error('mcp_tool_not_allowed');
    const response = await this.request('tools/call', { name, arguments: args }, this.callTransport);
    if (!response || typeof response !== 'object' || !('result' in response)) throw new Error('mcp_call_invalid');
    return response.result;
  }

  private async notify(method: string): Promise<void> {
    if (this.closed) throw new Error('mcp_client_closed');
    const result = await this.track(this.transport(this.server.endpoint, this.headers(), JSON.stringify({ jsonrpc: '2.0', method }), this.server.timeoutMs, this.closeController.signal));
    if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`mcp_http_${result.statusCode}`);
    if (result.truncated) throw new Error('mcp_response_truncated');
  }

  private async request(method: string, params: unknown, transport: McpTransport = this.transport): Promise<Record<string, unknown> | null> {
    if (this.closed) throw new Error('mcp_client_closed');
    const id = this.nextId++;
    const headers = this.headers();
    const result = await this.track(transport(this.server.endpoint, headers, JSON.stringify({ jsonrpc: '2.0', id, method, params }), this.server.timeoutMs, this.closeController.signal));
    const sessionId = result.headers?.['mcp-session-id'];
    if (sessionId) this.sessionId = sessionId;
    if (this.closed) {
      if (sessionId) await this.ensureSessionClosed(sessionId);
      throw new Error('mcp_client_closed');
    }
    if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`mcp_http_${result.statusCode}`);
    if (result.truncated) throw new Error('mcp_response_truncated');
    if (!result.body.trim()) return null;
    let response: unknown;
    try { response = parseResponseBody(result.contentType, result.body); } catch { throw new Error('mcp_response_invalid'); }
    if (!response || typeof response !== 'object') throw new Error('mcp_response_invalid');
    if (!('jsonrpc' in response) || response.jsonrpc !== '2.0') throw new Error('mcp_response_invalid');
    if (!('id' in response) || response.id !== id) throw new Error('mcp_response_id_mismatch');
    if ('error' in response) {
      const error = response.error as { code?: unknown };
      throw new Error(`mcp_rpc_error_${typeof error?.code === 'number' ? error.code : 'unknown'}`);
    }
    return response as Record<string, unknown>;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'NyatBot-Plugin-MCP/1.0',
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
      ...this.server.headers,
    };
  }
}
