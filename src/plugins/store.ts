import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  installedStateSchema, pluginBundleSchema,
  type InstalledPlugin, type InstalledState, type PluginBundle, type PluginManifest,
} from './schema.js';

export interface InstalledPluginView {
  manifest: PluginManifest;
  state: InstalledPlugin;
}

const PLUGIN_STATE_LOCK_FILE = '.installed.lock';
const PLUGIN_STATE_LOCK_TIMEOUT_MS = 10_000;

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function bundleHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/** File-backed plugin state. Bundles are content-addressed data-only JSON; no archive extraction. */
export class PluginStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly rootDir: string) {}

  private async ensureRoot(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.rootDir, 'bundles'), { recursive: true, mode: 0o700 });
    await chmod(this.rootDir, 0o700);
    await chmod(join(this.rootDir, 'bundles'), 0o700);
  }

  private async readState(): Promise<InstalledState> {
    try {
      const raw = await readFile(join(this.rootDir, 'installed.json'), 'utf8');
      return installedStateSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (isMissing(error)) return { schemaVersion: 1, plugins: [] };
      throw error;
    }
  }

  private async writeAtomicText(relativeName: string, body: string, beforeCommit?: () => void | Promise<void>): Promise<void> {
    await this.ensureRoot();
    const destination = join(this.rootDir, relativeName);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await chmod(dirname(destination), 0o700);
    const temporary = join(dirname(destination), `.${randomUUID()}.tmp`);
    await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
    await beforeCommit?.();
    await rename(temporary, destination);
    await chmod(destination, 0o600);
  }

  private async writeState(state: InstalledState, assertHeld?: () => void | Promise<void>): Promise<void> {
    await this.writeAtomicText('installed.json', JSON.stringify(installedStateSchema.parse(state), null, 2) + '\n', assertHeld);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async acquireMutationLock(): Promise<{ assertHeld: () => Promise<void>; release: () => Promise<void> }> {
    await this.ensureRoot();
    const lockPath = join(this.rootDir, PLUGIN_STATE_LOCK_FILE);
    const handle = await open(lockPath, 'a', 0o600);
    await chmod(lockPath, 0o600);

    // Node maps the fourth stdio entry to child fd 3. The short-lived flock
    // helper locks that inherited descriptor; the parent's duplicate keeps the
    // same open file description alive, so the kernel lock remains held until
    // the parent closes its handle. Helper exit therefore cannot drop the lock.
    const child = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'pipe', handle.fd] });
    let stderr = '';
    child.stderr?.on('data', chunk => {
      if (stderr.length < 1024) stderr += String(chunk);
    });
    let spawnError: Error | undefined;
    child.once('error', error => { spawnError = error; });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error, exitCode: number | null = child.exitCode): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.removeListener('error', onError);
          if (error) reject(error);
          else resolve(exitCode);
        };
        const onError = (error: Error): void => finish(error);
        child.once('error', onError);
        const timer = setTimeout(() => finish(new Error('plugin_state_lock_timeout')), PLUGIN_STATE_LOCK_TIMEOUT_MS);
        child.once('exit', (exitCode, signal) => {
          if (signal) finish(new Error(`plugin_state_lock_failed:${signal}`));
          else finish(undefined, exitCode);
        });
      });
      if (spawnError) throw spawnError;
      if (code !== 0) throw new Error(`plugin_state_lock_failed:${stderr.trim() || code}`);
    } catch (error) {
      child.kill();
      await handle.close().catch(() => {});
      throw error;
    }

    let released = false;
    const assertHeld = async (): Promise<void> => {
      if (released) throw new Error('plugin_state_lock_released');
      const [held, current] = await Promise.all([handle.stat(), stat(lockPath)]);
      if (held.dev !== current.dev || held.ino !== current.ino) {
        throw new Error('plugin_state_lock_inode_changed');
      }
    };
    await assertHeld();

    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await handle.close().catch(() => {});
    };
    return { assertHeld, release };
  }

  private exclusiveMutation<T>(operation: (state: InstalledState, assertHeld: () => Promise<void>) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const lock = await this.acquireMutationLock();
      try {
        const state = await this.readState();
        await lock.assertHeld();
        return await operation(state, lock.assertHeld);
      } finally {
        await lock.release();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async readBundle(record: InstalledPlugin): Promise<PluginBundle> {
    const raw = await readFile(join(this.rootDir, 'bundles', `${record.bundleSha256}.json`), 'utf8');
    if (bundleHash(raw) !== record.bundleSha256) throw new Error(`installed_plugin_hash_mismatch:${record.id}`);
    const bundle = pluginBundleSchema.parse(JSON.parse(raw));
    if (bundle.manifest.id !== record.id) throw new Error(`installed_plugin_id_mismatch:${record.id}`);
    if (bundle.manifest.version !== record.version) throw new Error(`installed_plugin_version_mismatch:${record.id}`);
    return bundle;
  }

  async list(): Promise<InstalledPluginView[]> {
    return this.exclusive(async () => {
      const state = await this.readState();
      return this.viewsFromState(state);
    });
  }

  /** Read bundle views for an already-locked state snapshot. */
  async viewsFromState(state: InstalledState): Promise<InstalledPluginView[]> {
    const views: InstalledPluginView[] = [];
    for (const record of state.plugins) {
      const bundle = await this.readBundle(record);
      views.push({ manifest: bundle.manifest, state: record });
    }
    return views;
  }

  async isCurrent(record: InstalledPlugin): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.readState();
      const current = state.plugins.find(item => item.id === record.id);
      if (!current) return false;
      const sameInstallation = current.installationId || record.installationId
        ? current.installationId === record.installationId
        : current.installedAt === record.installedAt;
      return current.enabled && current.bundleSha256 === record.bundleSha256 && sameInstallation;
    });
  }

  async getBundle(id: string): Promise<PluginBundle | null> {
    return this.exclusive(async () => {
      const state = await this.readState();
      const record = state.plugins.find(item => item.id === id);
      if (!record) return null;
      return this.readBundle(record);
    });
  }

  async install(
    bundle: PluginBundle,
    options: { beforeCommit?: (state: InstalledState) => Promise<void> } = {},
  ): Promise<InstalledPlugin> {
    const parsed = pluginBundleSchema.parse(bundle);
    const body = JSON.stringify(parsed, null, 2) + '\n';
    const sha256 = bundleHash(body);
    return this.exclusiveMutation(async (state, assertHeld) => {
      await options.beforeCommit?.(state);
      const previous = state.plugins.find(record => record.id === parsed.manifest.id);
      const record: InstalledPlugin = {
        id: parsed.manifest.id,
        version: parsed.manifest.version,
        enabled: previous?.enabled ?? true,
        installedAt: Date.now(),
        installationId: randomUUID(),
        bundleSha256: sha256,
      };
      // Content addressing keeps the previous bundle intact if the state commit fails.
      await this.writeAtomicText(`bundles/${sha256}.json`, body);
      const plugins = state.plugins.filter(item => item.id !== record.id);
      plugins.push(record);
      plugins.sort((a, b) => a.id.localeCompare(b.id));
      await this.writeState({ schemaVersion: 1, plugins }, assertHeld);
      return record;
    });
  }

  async uninstall(id: string): Promise<boolean> {
    return this.exclusiveMutation(async (state, assertHeld) => {
      const record = state.plugins.find(item => item.id === id);
      if (!record) return false;
      const plugins = state.plugins.filter(item => item.id !== id);
      await this.writeState({ schemaVersion: 1, plugins }, assertHeld);
      // Keep immutable content-addressed bundles so concurrent list/preload readers
      // that snapshotted the old state cannot race an uninstall's file deletion.
      return true;
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    return this.exclusiveMutation(async (state, assertHeld) => {
      const record = state.plugins.find(item => item.id === id);
      if (!record) return false;
      record.enabled = enabled;
      await this.writeState(state, assertHeld);
      return true;
    });
  }
}
