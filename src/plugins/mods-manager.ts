import { PluginManager } from './manager.js';
import { loadLocalMods, loadModPackage, modMarketEntry, type LoadedMod } from './mods.js';
import type { PluginMarketplaceStore } from './marketplace-store.js';
import { compareVersions } from './version.js';
import { pluginBundleSchema, type InstalledPlugin, type MarketPlugin, type PluginBundle } from './schema.js';

export interface ModMarketEntry extends MarketPlugin {
  source: 'local' | 'market';
  bundle?: PluginBundle;
}

export interface ModManagerOptions {
  pluginManager: PluginManager;
  localDir?: string;
  marketStore?: PluginMarketplaceStore;
}

export class ModManager {
  private readonly pluginManager: PluginManager;
  private readonly localDir?: string;
  private readonly marketStore?: PluginMarketplaceStore;

  constructor(options: ModManagerOptions) {
    this.pluginManager = options.pluginManager;
    this.localDir = options.localDir;
    this.marketStore = options.marketStore;
  }

  listInstalled(): ReturnType<PluginManager['listInstalled']> {
    return this.pluginManager.listInstalled();
  }

  uninstall(id: string): ReturnType<PluginManager['uninstall']> {
    return this.pluginManager.uninstall(id);
  }

  setEnabled(id: string, enabled: boolean): ReturnType<PluginManager['setEnabled']> {
    return this.pluginManager.setEnabled(id, enabled);
  }

  private async localEntries(): Promise<ModMarketEntry[]> {
    if (!this.localDir) return [];
    const mods = await loadLocalMods(this.localDir);
    return mods.map(mod => ({ ...modMarketEntry(mod), source: 'local', bundle: mod.bundle }));
  }

  private async marketEntries(): Promise<ModMarketEntry[]> {
    if (!this.marketStore) {
      try {
        return (await this.pluginManager.searchMarket()).map(entry => ({ ...entry, source: 'market' }));
      } catch (error) {
        if (error instanceof Error && error.message === 'plugin_market_https_required') return [];
        throw error;
      }
    }
    return this.marketStore.listApproved().flatMap((summary) => {
      try {
        const submission = this.marketStore!.getApprovedPackage(summary.pluginId, summary.version);
        if (!submission) return [];
        const bundle = pluginBundleSchema.parse(JSON.parse(submission.packageJson));
        return [{
          id: submission.pluginId,
          name: submission.name,
          version: submission.version,
          description: submission.description,
          ...(submission.author ? { author: submission.author } : {}),
          kinds: submission.kinds,
          permissions: submission.kinds,
          packageUrl: `./packages/${submission.pluginId}/${submission.version}.json`,
          sha256: submission.packageSha256,
          sizeBytes: submission.packageSize,
          source: 'market' as const,
          bundle,
        }];
      } catch {
        return [];
      }
    });
  }

  private async availableEntries(): Promise<ModMarketEntry[]> {
    const [local, market] = await Promise.all([this.localEntries(), this.marketEntries()]);
    const byId = new Map<string, ModMarketEntry>();
    for (const entry of [...market, ...local]) {
      const current = byId.get(entry.id);
      if (!current || compareVersions(entry.version, current.version) >= 0) byId.set(entry.id, entry);
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async searchMarket(query = ''): Promise<ModMarketEntry[]> {
    const needle = query.trim().toLowerCase();
    const entries = await this.availableEntries();
    if (!needle) return entries;
    return entries.map((entry) => {
      const id = entry.id.toLowerCase();
      const name = entry.name.toLowerCase();
      const description = entry.description.toLowerCase();
      const author = (entry.author ?? '').toLowerCase();
      const score = id === needle ? 100 : id.startsWith(needle) ? 80 : name.includes(needle) ? 60
        : description.includes(needle) ? 30 : author.includes(needle) ? 20 : 0;
      return { entry, score };
    }).filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
      .map(item => item.entry);
  }

  async getMarketEntry(id: string): Promise<ModMarketEntry> {
    const entry = (await this.availableEntries()).find(item => item.id === id);
    if (!entry) throw new Error('mod_not_in_market');
    return entry;
  }

  async listUpdates(): Promise<Array<{ id: string; installedVersion: string; marketVersion: string }>> {
    const installed = await this.pluginManager.listInstalled();
    if (!installed.length) return [];
    const market = new Map((await this.availableEntries()).map(entry => [entry.id, entry]));
    return installed.flatMap((view) => {
      const entry = market.get(view.state.id);
      if (!entry || compareVersions(entry.version, view.state.version) <= 0) return [];
      return [{ id: view.state.id, installedVersion: view.state.version, marketVersion: entry.version }];
    });
  }

  async install(id: string): Promise<InstalledPlugin> {
    const entry = await this.getMarketEntry(id);
    return entry.bundle
      ? this.pluginManager.installBundle(entry.bundle)
      : this.pluginManager.install(id);
  }

  async update(id: string): Promise<InstalledPlugin> {
    const entry = (await this.availableEntries()).find(item => item.id === id);
    if (!entry?.bundle) return this.pluginManager.update(id);
    const installed = (await this.pluginManager.listInstalled()).find(view => view.state.id === id);
    if (!installed) throw new Error('mod_not_installed');
    if (compareVersions(entry.bundle.manifest.version, installed.state.version) <= 0) throw new Error('mod_update_unavailable');
    return this.pluginManager.installBundle(entry.bundle, 'update');
  }

  async importFile(source: string): Promise<InstalledPlugin> {
    const mod: LoadedMod = await loadModPackage(source);
    return this.pluginManager.installBundle(mod.bundle);
  }
}
