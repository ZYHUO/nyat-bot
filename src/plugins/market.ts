import { createHash } from 'node:crypto';
import { fetchUrlPinned } from '../pipeline/tools/ssrf.js';
import {
  marketIndexSchema, pluginBundleSchema, MAX_PLUGIN_PACKAGE_BYTES,
  type MarketIndex, type MarketPlugin, type PluginBundle,
} from './schema.js';

export interface PluginHttpResult {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  finalUrl: string;
  truncated?: boolean;
}

export type PluginHttpRequest = (url: string, options: { timeoutMs: number; maxBytes: number }) => Promise<PluginHttpResult>;

const defaultRequest: PluginHttpRequest = async (url, options) => {
  const result = await fetchUrlPinned(url, {
    signal: AbortSignal.timeout(options.timeoutMs),
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    followRedirects: false,
  });
  return { statusCode: result.statusCode, body: result.body, headers: result.headers, finalUrl: result.finalUrl, truncated: result.truncated };
};

function requireHttps(url: string, code: string): void {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error(code); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error(code);
}

function checkedBody(result: PluginHttpResult, maxBytes: number, tooLargeCode: string, httpCode: string): string {
  if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`${httpCode}_${result.statusCode}`);
  if (result.truncated || Buffer.byteLength(result.body, 'utf8') > maxBytes) throw new Error(tooLargeCode);
  return result.body;
}

export async function fetchMarketIndex(indexUrl: string, request: PluginHttpRequest = defaultRequest): Promise<MarketIndex> {
  requireHttps(indexUrl, 'plugin_market_https_required');
  const result = await request(indexUrl, { timeoutMs: 15_000, maxBytes: 1024 * 1024 });
  const body = checkedBody(result, 1024 * 1024, 'plugin_market_too_large', 'plugin_market_http');
  try {
    return marketIndexSchema.parse(JSON.parse(body));
  } catch {
    throw new Error('plugin_market_invalid');
  }
}

export async function downloadPlugin(
  entry: MarketPlugin,
  indexUrl: string,
  request: PluginHttpRequest = defaultRequest,
): Promise<{ bundle: PluginBundle; sha256: string }> {
  let packageUrl: string;
  try { packageUrl = new URL(entry.packageUrl, indexUrl).href; } catch { throw new Error('plugin_package_url_invalid'); }
  requireHttps(packageUrl, 'plugin_package_https_required');
  const result = await request(packageUrl, { timeoutMs: 20_000, maxBytes: Math.min(entry.sizeBytes, MAX_PLUGIN_PACKAGE_BYTES) });
  const body = checkedBody(result, entry.sizeBytes, 'plugin_package_too_large', 'plugin_package_http');
  if (Buffer.byteLength(body, 'utf8') !== entry.sizeBytes) throw new Error('plugin_package_size_mismatch');
  const sha256 = createHash('sha256').update(body, 'utf8').digest('hex');
  if (sha256 !== entry.sha256) throw new Error('plugin_package_hash_mismatch');
  let bundle: PluginBundle;
  try { bundle = pluginBundleSchema.parse(JSON.parse(body)); } catch { throw new Error('plugin_package_invalid'); }
  if (bundle.manifest.id !== entry.id || bundle.manifest.version !== entry.version) {
    throw new Error('plugin_package_metadata_mismatch');
  }
  const actualKinds = [...new Set(bundle.manifest.permissions)].sort();
  const advertisedKinds = [...new Set(entry.kinds)].sort();
  const advertisedPermissions = [...new Set(entry.permissions)].sort();
  if (JSON.stringify(actualKinds) !== JSON.stringify(advertisedKinds)
    || JSON.stringify(actualKinds) !== JSON.stringify(advertisedPermissions)) {
    throw new Error('plugin_package_metadata_mismatch');
  }
  return { bundle, sha256 };
}
