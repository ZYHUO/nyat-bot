import { env } from '../env.js';
import { getDb } from '../db/sqlite.js';
import { PluginManager } from './manager.js';
import { ModManager } from './mods-manager.js';
import { PluginMarketplaceStore } from './marketplace-store.js';
import { PluginStore } from './store.js';

let manager: PluginManager | null = null;
let modManager: ModManager | null = null;

export function isPluginSystemEnabled(): boolean {
  return env().MODS_SYSTEM_ENABLED === true || env().PLUGIN_SYSTEM_ENABLED === true;
}

export function getPluginStore(): PluginStore {
  return new PluginStore(env().PLUGIN_STATE_DIR);
}

export function getPluginManager(): PluginManager {
  if (!manager) {
    manager = new PluginManager({
      rootDir: env().PLUGIN_STATE_DIR,
      indexUrl: env().PLUGIN_MARKET_INDEX_URL ?? '',
      builtinSkillsDir: env().SKILLS_DIR,
      builtinToolNames: async () => (await import('../pipeline/tools/registry.js')).getBuiltinToolNames(),
    });
  }
  return manager;
}

export function getModManager(): ModManager {
  if (!modManager) {
    modManager = new ModManager({
      pluginManager: getPluginManager(),
      localDir: env().MODS_DIR,
      marketStore: env().PLUGIN_MARKETPLACE_ENABLED ? new PluginMarketplaceStore(getDb()) : undefined,
    });
  }
  return modManager;
}
