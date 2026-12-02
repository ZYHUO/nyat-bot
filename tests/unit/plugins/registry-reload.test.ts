import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ loadSkills: vi.fn(), loadInstalledPluginTools: vi.fn(), pluginSystemEnabled: false }));
vi.mock('../../../src/env.js', () => ({ env: () => ({ SKILLS_DIR: './skills', PLUGIN_SYSTEM_ENABLED: mocks.pluginSystemEnabled }) }));
vi.mock('../../../src/pipeline/tools/skill-loader.js', () => ({ loadSkills: mocks.loadSkills }));
vi.mock('../../../src/plugins/index.js', () => ({ getPluginStore: vi.fn(), isPluginSystemEnabled: () => mocks.pluginSystemEnabled }));
vi.mock('../../../src/plugins/runtime.js', () => ({ loadInstalledPluginTools: mocks.loadInstalledPluginTools }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('skill registry hot reload', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.loadSkills.mockReset();
    mocks.loadInstalledPluginTools.mockReset();
    mocks.pluginSystemEnabled = false;
  });

  it('keeps built-in skills available and propagates total plugin-state load failures', async () => {
    mocks.pluginSystemEnabled = true;
    mocks.loadSkills.mockResolvedValue({ BUILTIN_TOOL: {} as never });
    mocks.loadInstalledPluginTools.mockRejectedValue(new Error('state read failed'));
    const registry = await import('../../../src/pipeline/tools/registry.js');
    await expect(registry.preloadSkills()).rejects.toThrow('state read failed');
    expect(registry.listLoadedSkillNames()).toEqual(['BUILTIN_TOOL']);
  });

  it('keeps the previous cache visible while a reload is in flight', async () => {
    mocks.loadSkills.mockResolvedValueOnce({ OLD_TOOL: {} as never });
    const registry = await import('../../../src/pipeline/tools/registry.js');
    await registry.preloadSkills();
    const next = deferred<Record<string, never>>();
    mocks.loadSkills.mockReturnValueOnce(next.promise);
    const reload = registry.reloadSkills();
    expect(registry.listLoadedSkillNames()).toEqual(['OLD_TOOL']);
    next.resolve({ NEW_TOOL: {} as never });
    await reload;
    expect(registry.listLoadedSkillNames()).toEqual(['NEW_TOOL']);
  });

  it('does not let an older preload overwrite a newer reload', async () => {
    const first = deferred<Record<string, never>>();
    const second = deferred<Record<string, never>>();
    mocks.loadSkills.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const registry = await import('../../../src/pipeline/tools/registry.js');
    const oldLoad = registry.preloadSkills();
    const newLoad = registry.reloadSkills();
    second.resolve({ NEW_TOOL: {} as never });
    await newLoad;
    first.resolve({ OLD_TOOL: {} as never });
    await oldLoad;
    expect(registry.listLoadedSkillNames()).toEqual(['NEW_TOOL']);
  });
});
