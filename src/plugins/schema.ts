import { z } from 'zod';
import { parameterNameSchema, skillSchema } from '../pipeline/tools/skill-loader.js';

export const PLUGIN_SCHEMA_VERSION = 1 as const;
export const MAX_PLUGIN_PACKAGE_BYTES = 2 * 1024 * 1024;

const idSchema = z.string().min(2).max(64).regex(/^[a-z0-9][a-z0-9-]*$/);
const versionSchema = z.string().max(40).regex(
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/,
);
const permissionSchema = z.enum(['skill', 'mcp']);
const headerSchema = z.record(
  z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
  z.string().max(1024).refine(value => !/[\r\n]/.test(value), 'header values must not contain CR/LF'),
);
const pluginParamSchema = z.object({
  type: z.enum(['string', 'number', 'boolean']).default('string'),
  description: z.string().max(500).default(''),
  required: z.boolean().default(true),
});
export const pluginSkillSchema = skillSchema.extend({
  name: z.string().min(1).max(64).regex(/^[A-Z0-9_]+$/),
  description: z.string().min(1).max(4000),
  parameters: z.record(parameterNameSchema, pluginParamSchema)
    .refine(parameters => Object.keys(parameters).length <= 64, 'too many parameters').default({}),
});

function safeHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch { return false; }
}

export const mcpServerSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  endpoint: z.string().max(2048).url().refine(safeHttpsUrl, 'MCP endpoints must use HTTPS without embedded credentials'),
  headers: headerSchema.default({}),
  allowedTools: z.array(z.string().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/)).max(128).optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).default(15_000),
}).strict();
export type McpServerDefinition = z.infer<typeof mcpServerSchema>;

export const pluginManifestBaseSchema = z.object({
  schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
  id: idSchema,
  name: z.string().min(1).max(80),
  version: versionSchema,
  description: z.string().min(1).max(500),
  author: z.string().min(1).max(80).optional(),
  permissions: z.array(permissionSchema).max(2).default([]),
  skills: z.array(pluginSkillSchema).max(32).default([]).transform(skills => skills.map(skill => ({
    ...skill,
    trusted: false,
    execute: skill.execute.type === 'http'
      ? (() => { const safe = { ...skill.execute }; delete safe.allowedHosts; return safe; })()
      : skill.execute,
  }))),
  mcpServers: z.array(mcpServerSchema).max(16).default([]),
}).strict();

export const pluginManifestSchema = pluginManifestBaseSchema.superRefine((manifest, ctx) => {
  if (manifest.skills.length === 0 && manifest.mcpServers.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'plugin must contain at least one skill or MCP server' });
  }
  const skillNames = manifest.skills.map(skill => skill.name);
  if (new Set(skillNames).size !== skillNames.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate skill name' });
  }
  for (const skill of manifest.skills) {
    if (!/^[A-Z0-9_]+$/.test(skill.name) || skill.name.length > 64 || skill.name.startsWith('MCP_') || skill.execute.type === 'script') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'plugins may only contain data-only HTTP skills with uppercase tool names' });
    }
  }
  const mcpIds = manifest.mcpServers.map(server => server.id);
  if (new Set(mcpIds).size !== mcpIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate MCP server id' });
  }
  const required = new Set<string>();
  if (manifest.skills.length) required.add('skill');
  if (manifest.mcpServers.length) required.add('mcp');
  if (required.size !== manifest.permissions.length || [...required].some(value => !manifest.permissions.includes(value as 'skill' | 'mcp'))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'permissions must exactly match packaged capabilities' });
  }
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const pluginBundleSchema = z.object({
  schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
  manifest: pluginManifestSchema,
}).strict();
export type PluginBundle = z.infer<typeof pluginBundleSchema>;

export const MOD_SCHEMA_VERSION = 1 as const;
export const modManifestInputSchema = z.object({
  schemaVersion: z.literal(MOD_SCHEMA_VERSION),
  type: z.literal('mod').optional(),
  id: idSchema,
  name: z.string().min(1).max(80),
  version: versionSchema,
  description: z.string().min(1).max(500),
  author: z.string().min(1).max(80).optional(),
  permissions: z.array(permissionSchema).max(2).optional(),
  skills: z.array(pluginSkillSchema).max(32).optional(),
  mcpServers: z.array(mcpServerSchema).max(16).default([]),
}).strict();
export type ModManifestInput = z.infer<typeof modManifestInputSchema>;

export const modBundleSchema = z.object({
  schemaVersion: z.literal(MOD_SCHEMA_VERSION),
  type: z.literal('mod').optional(),
  manifest: modManifestInputSchema,
}).strict();
export type ModBundle = z.infer<typeof modBundleSchema>;

const packageUrlSchema = z.string().min(1).max(2048).refine(value => {
  if (/^https:\/\//i.test(value)) return safeHttpsUrl(value);
  return /^(?:\.\/|packages\/)[A-Za-z0-9._/-]+$/.test(value) && !value.includes('..');
}, 'package URL must be HTTPS or a safe relative marketplace path');

export const marketPluginSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(80),
  version: versionSchema,
  description: z.string().min(1).max(500),
  author: z.string().min(1).max(80).optional(),
  kinds: z.array(permissionSchema).min(1).max(2),
  permissions: z.array(permissionSchema).max(2),
  packageUrl: packageUrlSchema,
  sha256: z.string().length(64).regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().positive().max(MAX_PLUGIN_PACKAGE_BYTES),
}).strict();
export type MarketPlugin = z.infer<typeof marketPluginSchema>;

export const marketIndexSchema = z.object({
  schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
  plugins: z.array(marketPluginSchema).max(500),
}).strict().superRefine((index, ctx) => {
  const ids = index.plugins.map(plugin => plugin.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate plugin id in market index' });
  }
});
export type MarketIndex = z.infer<typeof marketIndexSchema>;

export const installedPluginSchema = z.object({
  id: idSchema,
  version: versionSchema,
  enabled: z.boolean(),
  installedAt: z.number().int().nonnegative(),
  installationId: z.string().uuid().optional(),
  bundleSha256: z.string().length(64).regex(/^[a-f0-9]{64}$/),
}).strict();
export type InstalledPlugin = z.infer<typeof installedPluginSchema>;

export const installedStateSchema = z.object({
  schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
  plugins: z.array(installedPluginSchema).max(200),
}).strict();
export type InstalledState = z.infer<typeof installedStateSchema>;
