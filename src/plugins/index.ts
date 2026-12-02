import { env } from '../env.js';
import { PluginManager } from './manager.js';
import { PluginStore } from './store.js';

let manager: PluginManager | null = null;

export function isPluginSystemEnabled(): boolean {
  return env().PLUGIN_SYSTEM_ENABLED === true;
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
