import { getRedis } from '../db/redis.js';
import { logger } from '../shared/logger.js';

export const PLUGIN_REVISION_KEY = 'xxb:plugins:revision';
const PLUGIN_REVISION_POLL_MS = 2000;

/** Notify every NyatBot role process that installed plugin state changed. */
export async function publishPluginRevision(): Promise<number> {
  return getRedis().incr(PLUGIN_REVISION_KEY);
}

/** Poll the shared revision and reload tools in worker/ingress/cron processes. */
export function startPluginReloadListener(onReload: () => Promise<void>): () => void {
  let stopped = false;
  let polling = false;
  let lastRevision: number | null = null;
  let reloading: Promise<boolean> | null = null;

  const trigger = (): Promise<boolean> => {
    if (reloading) return reloading;
    reloading = Promise.resolve().then(onReload)
      .then(() => true)
      .catch(error => {
        logger.warn({ err: error }, 'Cross-process plugin reload failed');
        return false;
      })
      .finally(() => { reloading = null; });
    return reloading;
  };

  const tick = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      const raw = await getRedis().get(PLUGIN_REVISION_KEY);
      if (stopped) return;
      const revision = raw === null ? 0 : Number(raw);
      if (!Number.isSafeInteger(revision) || revision < 0) return;
      if (lastRevision === null) {
        if (await trigger()) lastRevision = revision;
        return;
      }
      if (revision === lastRevision) return;
      if (await trigger()) lastRevision = revision;
    } catch (error) {
      logger.warn({ err: error }, 'Plugin revision poll failed');
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, PLUGIN_REVISION_POLL_MS);
  timer.unref();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
