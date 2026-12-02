import type { PluginBundle } from './schema.js';
import { isPrivateOrBlockedIp } from '../pipeline/tools/ssrf.js';
import { MCP_ENV_PLACEHOLDER_PATTERN, envPlaceholders, unsupportedEnvPlaceholders } from './env-placeholder.js';

export interface DeterministicReview {
  ok: boolean;
  issues: string[];
  requiredEnv: string[];
}

function normalizedTemplateUrl(value: string): string {
  return value.replace(/\{\{[A-Za-z0-9_]+\}\}/g, 'template');
}

function reviewUrl(value: string, label: string, issues: string[]): void {
  if (envPlaceholders(value).length > 0) {
    issues.push(`${label}: environment placeholders in URLs are not supported`);
  }
  let parsed: URL;
  try {
    parsed = new URL(normalizedTemplateUrl(value));
  } catch {
    issues.push(`${label}: invalid URL`);
    return;
  }
  if (parsed.protocol !== 'https:') issues.push(`${label}: URL must use HTTPS`);
  if (parsed.username || parsed.password) issues.push(`${label}: URL must not embed credentials`);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    issues.push(`${label}: local/private host is not allowed`);
  } else if (isPrivateOrBlockedIp(host)) {
    issues.push(`${label}: private/loopback IP is not allowed`);
  }
}

function collectEnvPlaceholders(value: string, found: Set<string>): void {
  for (const match of value.matchAll(MCP_ENV_PLACEHOLDER_PATTERN)) found.add(match[1]!);
}

function reviewHeaders(headers: Record<string, string> | undefined, label: string, issues: string[], env: Set<string>, allowEnv: boolean): void {
  if (!headers) return;
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(value)) issues.push(`${label}: header ${name} contains CR/LF`);
    if (allowEnv) {
      for (const placeholder of unsupportedEnvPlaceholders(value)) {
        issues.push(`${label}: header ${name} uses unsupported environment placeholder ${placeholder}`);
      }
      collectEnvPlaceholders(value, env);
    } else if (envPlaceholders(value).length > 0) {
      issues.push(`${label}: header ${name} uses unsupported environment placeholders`);
    }
  }
}

export function reviewPluginBundle(bundle: PluginBundle): DeterministicReview {
  const issues: string[] = [];
  const env = new Set<string>();
  for (const skill of bundle.manifest.skills) {
    if (skill.execute.type !== 'http') {
      issues.push(`skill ${skill.name}: only data-only HTTP execution is allowed`);
      continue;
    }
    reviewUrl(skill.execute.url, `skill ${skill.name}`, issues);
    reviewHeaders(skill.execute.headers, `skill ${skill.name}`, issues, env, false);
  }
  for (const server of bundle.manifest.mcpServers) {
    reviewUrl(server.endpoint, `MCP ${server.id}`, issues);
    reviewHeaders(server.headers, `MCP ${server.id}`, issues, env, true);
  }
  return { ok: issues.length === 0, issues, requiredEnv: [...env].sort() };
}
