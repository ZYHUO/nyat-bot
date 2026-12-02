import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const dnsTable = new Map<string, string[]>();
vi.mock('dns/promises', () => ({
  lookup: async (host: string) => (dnsTable.get(host) ?? []).map(address => ({ address, family: address.includes(':') ? 6 : 4 })),
}));

const outbound: Array<{ host: string; path: string }> = [];
let reply: { status: number; headers: Record<string, string>; body: string; extraChunk?: string } = { status: 302, headers: { location: 'http://example.test/redirected' }, body: '' };
function fakeRequest(options: Record<string, unknown>, callback: (response: unknown) => void): EventEmitter {
  const request = new EventEmitter() as EventEmitter & { write: () => void; end: () => void; destroy: () => void; setTimeout: () => void; setHeader: () => void };
  outbound.push({ host: String(options.hostname), path: String(options.path) });
  request.write = () => {};
  request.destroy = () => {};
  request.setTimeout = () => {};
  request.setHeader = () => {};
  request.end = () => {
    const response = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; setEncoding: () => void; resume: () => void; destroy: () => void };
    response.statusCode = reply.status;
    response.headers = reply.headers;
    response.setEncoding = () => {};
    response.resume = () => {};
    response.destroy = () => { setImmediate(() => response.emit('close')); };
    callback(response);
    setImmediate(() => {
      response.emit('data', Buffer.from(reply.body));
      if (reply.extraChunk) response.emit('data', Buffer.from(reply.extraChunk));
      response.emit('end');
    });
  };
  return request;
}
vi.mock('node:http', async original => ({ ...(await original<typeof import('node:http')>()), request: fakeRequest }));
vi.mock('node:https', async original => ({ ...(await original<typeof import('node:https')>()), request: fakeRequest }));

const { fetchUrlPinned } = await import('../../../../src/pipeline/tools/ssrf.js');
const { defaultMcpTransport } = await import('../../../../src/plugins/mcp-client.js');

describe('pinned fetch redirect policy', () => {
  it('reports when the response body was truncated by the byte cap', async () => {
    dnsTable.set('example.test', ['93.184.216.34']);
    reply = { status: 200, headers: {}, body: 'abcdef' };
    const result = await fetchUrlPinned('https://example.test/large', { maxBytes: 3 });
    expect(result.body).toBe('abc');
    expect(result.truncated).toBe(true);
  });

  it('detects trailing bytes after an exact-fill chunk', async () => {
    dnsTable.set('example.test', ['93.184.216.34']);
    reply = { status: 200, headers: {}, body: 'abc', extraChunk: 'def' };
    const result = await fetchUrlPinned('https://example.test/exact-fill', { maxBytes: 3 });
    expect(result.body).toBe('abc');
    expect(result.truncated).toBe(true);
  });

  it('propagates truncation through the default MCP transport', async () => {
    dnsTable.set('example.test', ['93.184.216.34']);
    reply = { status: 200, headers: { 'content-type': 'application/json' }, body: '{}'.padEnd(2 * 1024 * 1024 + 1, 'x') };
    const result = await defaultMcpTransport('https://example.test/mcp', {}, '{}', 1000);
    expect(result.body).toHaveLength(2 * 1024 * 1024);
    expect(result.truncated).toBe(true);
  });

  it('returns a redirect without following it when redirects are disabled', async () => {
    dnsTable.set('example.test', ['93.184.216.34']);
    outbound.length = 0;
    reply = { status: 302, headers: { location: 'http://example.test/redirected' }, body: '' };
    const result = await fetchUrlPinned('https://example.test/start', { followRedirects: false });
    expect(result.statusCode).toBe(302);
    expect(result.finalUrl).toBe('https://example.test/start');
    expect(outbound).toEqual([{ host: '93.184.216.34', path: '/start' }]);
  });
});
