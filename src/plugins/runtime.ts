import { createHash } from 'node:crypto';
import { z } from 'zod';
import { tool } from 'ai';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { skillEntry, type LoadedSkillEntry } from '../pipeline/tools/skill-loader.js';
import { McpClient, defaultMcpTransport, defaultMcpCloseTransport, type McpTransport } from './mcp-client.js';
import type { InstalledPluginView, PluginStore } from './store.js';
import type { McpServerDefinition, InstalledPlugin } from './schema.js';
import { MCP_ENV_PLACEHOLDER_PATTERN, envPlaceholders, unsupportedEnvPlaceholders } from './env-placeholder.js';

export interface InstalledPluginToolsOptions {
  store: PluginStore;
  mcpTransport?: McpTransport;
  mcpCloseTransport?: McpTransport;
}

const MCP_LOAD_BUDGET_MS = 30_000;
const MAX_TOTAL_PLUGIN_TOOLS = 256;
const MAX_TOTAL_PLUGIN_DESCRIPTION_CHARS = 200_000;

interface PluginToolSet {
  entries: Record<string, LoadedSkillEntry>;
  clients: McpClient[];
  active: boolean;
}

let activePluginToolSet: PluginToolSet | null = null;
let pluginLoadGeneration = 0;

async function closeClient(client: McpClient): Promise<void> {
  try { await withDeadline(client.close(), 5_000, 'mcp_close_timeout'); }
  catch (error) { logger.warn({ err: error }, 'MCP plugin session close failed'); }
}

async function closeClients(clients: McpClient[]): Promise<void> {
  await Promise.allSettled(clients.map(closeClient));
}

const inFlightPluginToolSets = new Set<PluginToolSet>();

async function disposeCurrentToolSet(): Promise<void> {
  const current = activePluginToolSet;
  activePluginToolSet = null;
  if (current) current.active = false;
  const pending = [...inFlightPluginToolSets];
  for (const toolSet of pending) toolSet.active = false;
  const clients = [
    ...(current?.clients ?? []),
    ...pending.flatMap(toolSet => toolSet.clients),
  ];
  await closeClients(clients);
}

/** Revoke every captured plugin executor and close all MCP sessions. */
export async function disposeInstalledPluginTools(): Promise<void> {
  pluginLoadGeneration++;
  await disposeCurrentToolSet();
}

function revocationAwareEntry(
  entry: LoadedSkillEntry,
  isActive: () => boolean,
  assertCurrent: () => Promise<void>,
): LoadedSkillEntry {
  return {
    parameterSchema: entry.parameterSchema,
    tool: tool({
      description: entry.tool.description,
      parameters: entry.parameterSchema,
      execute: async (args, options) => {
        if (!isActive()) throw new Error('plugin_tool_revoked');
        await assertCurrent();
        if (!isActive()) throw new Error('plugin_tool_revoked');
        const execute = entry.tool.execute;
        if (!execute) throw new Error('plugin_tool_execute_missing');
        return execute(args, options);
      },
    }),
  };
}

async function assertPluginCurrent(store: PluginStore, record: InstalledPlugin): Promise<void> {
  if (!(await store.isCurrent(record))) throw new Error('plugin_tool_revoked');
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), Math.max(1, timeoutMs));
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

function resolveHeaders(pluginId: string, server: McpServerDefinition): Record<string, string> {
  const config = env() as unknown as Record<string, unknown>;
  const prefix = `${pluginId}:${server.id}:`;
  const allowed = new Set(Array.isArray(config.PLUGIN_MCP_ALLOWED_ENV) ? config.PLUGIN_MCP_ALLOWED_ENV.map(String)
    .filter(grant => grant.startsWith(prefix))
    .map(grant => grant.slice(prefix.length)) : []);
  return Object.fromEntries(Object.entries(server.headers).map(([key, value]) => {
    const unsupported = unsupportedEnvPlaceholders(value);
    if (unsupported.length > 0) throw new Error(`plugin_env_placeholder_invalid:${unsupported[0]}`);
    const resolved = value.replace(MCP_ENV_PLACEHOLDER_PATTERN, (_match, name: string) => {
      if (!allowed.has(name)) throw new Error(`plugin_env_not_allowed:${name}`);
      const candidate = config[name];
      const replacement = typeof candidate === 'string' && candidate ? candidate : process.env[name];
      if (typeof replacement !== 'string' || !replacement) throw new Error(`plugin_env_missing:${name}`);
      return replacement;
    });
    return [key, resolved];
  }));
}

function mcpToolName(pluginId: string, serverId: string, toolName: string): string {
  const raw = `MCP_${pluginId}_${serverId}_${toolName}`.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  if (raw.length <= 64) return raw;
  return `${raw.slice(0, 55)}_${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`.toUpperCase();
}

function collisionSafeMcpToolName(pluginId: string, serverId: string, toolName: string): string {
  return `MCP_${createHash('sha256').update(`${pluginId}\0${serverId}\0${toolName}`).digest('hex').slice(0, 24)}`;
}

export async function loadInstalledPluginTools(options: InstalledPluginToolsOptions): Promise<Record<string, LoadedSkillEntry>> {
  const generation = ++pluginLoadGeneration;
  const loaded: Record<string, LoadedSkillEntry> = {};
  const toolSet: PluginToolSet = { entries: loaded, clients: [], active: true };
  await disposeCurrentToolSet();
  inFlightPluginToolSets.add(toolSet);
  try {
    if (generation !== pluginLoadGeneration || !toolSet.active) return {};
    let installed: InstalledPluginView[];
    try {
      installed = await options.store.list();
    } catch (error) {
      logger.error({ err: error }, 'Failed to load installed plugin state; preserving built-in skills and retrying revision');
      throw error;
    }
    if (generation !== pluginLoadGeneration || !toolSet.active) return {};

    const deadline = Date.now() + MCP_LOAD_BUDGET_MS;
    const baseTransport = options.mcpTransport ?? defaultMcpTransport;
    const baseCloseTransport = options.mcpCloseTransport ?? defaultMcpCloseTransport;
    let totalTools = 0;
    let descriptionChars = 0;

    for (const { manifest, state } of installed) {
      if (generation !== pluginLoadGeneration || !toolSet.active) break;
      if (!state.enabled) continue;
      for (const skill of manifest.skills) {
        if (totalTools >= MAX_TOTAL_PLUGIN_TOOLS) {
          logger.warn({ plugin: manifest.id }, 'Aggregate plugin tool limit reached');
          break;
        }
        if (loaded[skill.name]) {
          logger.warn({ plugin: manifest.id, skill: skill.name }, 'Installed plugin tool name collision; skipping');
          continue;
        }
        const skillChars = skill.name.length + skill.description.length
          + Object.values(skill.parameters).reduce((total, parameter) => total + parameter.description.length, 0);
        if (descriptionChars + skillChars > MAX_TOTAL_PLUGIN_DESCRIPTION_CHARS) {
          logger.warn({ plugin: manifest.id, skill: skill.name }, 'Aggregate plugin description budget reached');
          continue;
        }
        loaded[skill.name] = revocationAwareEntry(
          skillEntry(skill),
          () => toolSet.active,
          () => assertPluginCurrent(options.store, state),
        );
        totalTools++;
        descriptionChars += skillChars;
      }
      for (const server of manifest.mcpServers) {
        if (generation !== pluginLoadGeneration || !toolSet.active) break;
        if (totalTools >= MAX_TOTAL_PLUGIN_TOOLS) break;
        if (Date.now() >= deadline) {
          logger.warn({ plugin: manifest.id }, 'MCP load deadline reached; skipping remaining servers');
          break;
        }
        let client: McpClient | null = null;
        try {
          if (envPlaceholders(server.endpoint).length > 0) {
            throw new Error(`plugin_env_placeholder_invalid_endpoint:${server.id}`);
          }
          const transport: McpTransport = (url, headers, body, timeoutMs, signal) => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return Promise.reject(new Error('mcp_load_deadline'));
            return withDeadline(baseTransport(url, headers, body, Math.min(timeoutMs, remaining), signal), remaining, 'mcp_load_deadline');
          };
          client = new McpClient({ ...server, headers: resolveHeaders(manifest.id, server) }, transport, baseTransport, baseCloseTransport);
          toolSet.clients.push(client);
          const tools = await client.listTools();
          if (generation !== pluginLoadGeneration || !toolSet.active) {
            await closeClient(client);
            toolSet.clients = toolSet.clients.filter(value => value !== client);
            break;
          }
          const allowed = server.allowedTools ? new Set(server.allowedTools) : null;
          for (const definition of tools) {
            if (allowed && !allowed.has(definition.name)) continue;
            if (totalTools >= MAX_TOTAL_PLUGIN_TOOLS) {
              logger.warn({ plugin: manifest.id, server: server.id }, 'Aggregate plugin tool limit reached');
              break;
            }
            const description = `${server.name}: ${definition.description ?? definition.name}. Input JSON schema: ${JSON.stringify(definition.inputSchema).slice(0, 4000)}`;
            if (descriptionChars + description.length > MAX_TOTAL_PLUGIN_DESCRIPTION_CHARS) {
              logger.warn({ plugin: manifest.id, server: server.id, tool: definition.name }, 'Aggregate plugin description budget reached');
              continue;
            }
            let name = mcpToolName(manifest.id, server.id, definition.name);
            if (loaded[name]) name = collisionSafeMcpToolName(manifest.id, server.id, definition.name);
            if (loaded[name]) {
              logger.warn({ plugin: manifest.id, server: server.id, tool: definition.name }, 'Installed MCP tool name collision; skipping');
              continue;
            }
            const toolName = definition.name;
            const parameters = z.record(z.unknown());
            loaded[name] = {
              parameterSchema: parameters,
              tool: tool({
                description,
                parameters,
                execute: async (args: Record<string, unknown>) => {
                  if (!toolSet.active) throw new Error('plugin_tool_revoked');
                  if (!(await options.store.isCurrent(state))) {
                    await closeClient(client!);
                    throw new Error('plugin_tool_revoked');
                  }
                  try { return await client!.callTool(toolName, args); }
                  catch (error) {
                    logger.warn({ plugin: manifest.id, server: server.id, tool: toolName, err: error }, 'MCP plugin tool failed');
                    return { error: error instanceof Error ? error.message : String(error) };
                  }
                },
              }),
            };
            totalTools++;
            descriptionChars += description.length;
          }
        } catch (error) {
          if (client) {
            await closeClient(client);
            toolSet.clients = toolSet.clients.filter(value => value !== client);
          }
          logger.warn({ plugin: manifest.id, server: server.id, err: error }, 'Installed MCP server could not be loaded');
        }
      }
    }
    if (generation !== pluginLoadGeneration || !toolSet.active) return {};
    activePluginToolSet = toolSet;
    return loaded;
  } finally {
    inFlightPluginToolSets.delete(toolSet);
    if (toolSet.active && activePluginToolSet !== toolSet) {
      toolSet.active = false;
      await closeClients(toolSet.clients);
    }
  }
}
