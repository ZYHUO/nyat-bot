import { downloadPlugin, fetchMarketIndex, type PluginHttpRequest } from './market.js';
import { loadSkills } from '../pipeline/tools/skill-loader.js';
import type { InstalledPluginView } from './store.js';
import { PluginStore } from './store.js';
import type { MarketIndex, MarketPlugin, PluginBundle } from './schema.js';
import { compareVersions } from './version.js';

const RESERVED_TOOL_NAMES = new Set([
  'SEARCH', 'FETCH', 'RECALL', 'IP_QUALITY', 'ADD_TIMER', 'LIST_TIMERS', 'DELETE_TIMER',
  'BOT_KNOWLEDGE', 'USE_BOT_COMMAND', 'CREATE_POLL', 'QUERY_MEMORY', 'QUERY_PERSON_PROFILE',
  'FETCH_HISTORY', 'SEND_IMAGE', 'QUERY_JARGON',
]);

export interface PluginManagerOptions {
  rootDir: string;
  indexUrl: string;
  request?: PluginHttpRequest;
  builtinSkillsDir?: string;
  builtinToolNames?: () => Promise<string[]> | string[];
}

export interface PluginUpdateInfo {
  id: string;
  installedVersion: string;
  marketVersion: string;
}

export class PluginManager {
  private readonly store: PluginStore;
  private readonly indexUrl: string;
  private readonly request?: PluginHttpRequest;
  private readonly builtinSkillsDir?: string;
  private readonly builtinToolNames?: () => Promise<string[]> | string[];
  mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: PluginManagerOptions) {
    this.store = new PluginStore(options.rootDir);
    this.indexUrl = options.indexUrl;
    this.request = options.request;
    this.builtinSkillsDir = options.builtinSkillsDir;
    this.builtinToolNames = options.builtinToolNames;
  }

  async listInstalled(): Promise<InstalledPluginView[]> {
    return this.store.list();
  }

  async searchMarket(query = ''): Promise<MarketPlugin[]> {
    const index = await this.loadMarket();
    const needle = query.trim().toLowerCase();
    if (!needle) return index.plugins;
    return index.plugins.filter(plugin => [plugin.id, plugin.name, plugin.description, plugin.author ?? '']
      .some(value => value.toLowerCase().includes(needle)));
  }

  async getMarketEntry(id: string): Promise<MarketPlugin> {
    const entry = (await this.loadMarket()).plugins.find(plugin => plugin.id === id);
    if (!entry) throw new Error('plugin_not_in_market');
    return entry;
  }

  async listUpdates(): Promise<PluginUpdateInfo[]> {
    const installed = await this.store.list();
    if (!installed.length) return [];
    const index = await this.loadMarket();
    const market = new Map(index.plugins.map(plugin => [plugin.id, plugin]));
    return installed.flatMap(view => {
      const entry = market.get(view.state.id);
      if (!entry || compareVersions(entry.version, view.state.version) <= 0) return [];
      return [{ id: view.state.id, installedVersion: view.state.version, marketVersion: entry.version }];
    });
  }

  async install(id: string): Promise<InstalledPluginView['state']> {
    return this.exclusive(() => this.installOnce(id));
  }

  async installBundle(bundle: PluginBundle, mode: 'install' | 'update' = 'install'): Promise<InstalledPluginView['state']> {
    return this.exclusive(() => this.installBundleOnce(bundle, mode));
  }

  async update(id: string): Promise<InstalledPluginView['state']> {
    return this.exclusive(() => this.installOnce(id, 'update'));
  }

  async uninstall(id: string): Promise<boolean> {
    return this.exclusive(() => this.store.uninstall(id));
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    return this.exclusive(() => this.store.setEnabled(id, enabled));
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async installOnce(id: string, mode: 'install' | 'update' = 'install'): Promise<InstalledPluginView['state']> {
    const index = await this.loadMarket();
    const entry = index.plugins.find(plugin => plugin.id === id);
    if (!entry) throw new Error('plugin_not_in_market');
    const { bundle } = await downloadPlugin(entry, this.indexUrl, this.request);
    return this.installBundleOnce(bundle, mode);
  }

  private async installBundleOnce(bundle: PluginBundle, mode: 'install' | 'update'): Promise<InstalledPluginView['state']> {
    const id = bundle.manifest.id;
    const skillNames = bundle.manifest.skills.map(skill => skill.name);
    return this.store.install(bundle, {
      beforeCommit: async state => {
        if (mode === 'update') {
          const current = state.plugins.find(record => record.id === id);
          if (!current) throw new Error('plugin_not_installed');
          if (compareVersions(bundle.manifest.version, current.version) <= 0) throw new Error('plugin_update_unavailable');
        }
        await this.assertNoConflicts(skillNames, id, await this.store.viewsFromState(state));
      },
    });
  }

  private loadMarket(): Promise<MarketIndex> {
    return fetchMarketIndex(this.indexUrl, this.request);
  }

  private async assertNoConflicts(skillNames: string[], pluginId: string, installed: InstalledPluginView[]): Promise<void> {
    const used = new Set(RESERVED_TOOL_NAMES);
    if (this.builtinToolNames) {
      for (const name of await this.builtinToolNames()) used.add(name);
    }
    if (this.builtinSkillsDir) {
      const builtins = await loadSkills(this.builtinSkillsDir);
      for (const name of Object.keys(builtins)) used.add(name);
    }
    for (const view of installed) {
      if (view.state.id === pluginId) continue;
      for (const skill of view.manifest.skills) used.add(skill.name);
    }
    const seen = new Set<string>();
    for (const name of skillNames) {
      if (seen.has(name) || used.has(name)) throw new Error(`plugin_skill_name_reserved:${name}`);
      seen.add(name);
    }
  }
}
