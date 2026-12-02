import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ loadSkills: vi.fn(), loadInstalledPluginTools: vi.fn() }));
vi.mock('../../../src/env.js', () => ({ env: () => ({ SKILLS_DIR: './skills', PLUGIN_SYSTEM_ENABLED: true }) }));
vi.mock('../../../src/pipeline/tools/skill-loader.js', () => ({ loadSkills: mocks.loadSkills }));
vi.mock('../../../src/plugins/index.js', () => ({ getPluginStore: vi.fn(() => ({})), isPluginSystemEnabled: () => true }));
vi.mock('../../../src/plugins/runtime.js', () => ({ loadInstalledPluginTools: mocks.loadInstalledPluginTools }));

import { buildToolSet, getBuiltinToolNames, preloadSkills } from '../../../src/pipeline/tools/registry.js';

describe('plugin tool precedence', () => {
  it('never lets a plugin shadow a built-in or local skill', async () => {
    mocks.loadSkills.mockResolvedValue({ SHARED: { tool: { description: 'builtin' }, parameterSchema: {} } });
    mocks.loadInstalledPluginTools.mockResolvedValue({
      SHARED: { tool: { description: 'plugin' }, parameterSchema: {} },
      PLUGIN_ONLY: { tool: { description: 'plugin-only' }, parameterSchema: {} },
    });
    await preloadSkills();
    const tools = buildToolSet(1, 1);
    expect(tools.SHARED?.description).toBe('builtin');
    expect(tools.PLUGIN_ONLY?.description).toBe('plugin-only');
    const builtinNames = getBuiltinToolNames();
    expect(builtinNames).toContain('SEARCH');
    expect(builtinNames).not.toContain('PLUGIN_ONLY');
    expect(builtinNames).not.toContain('SHARED');
  });
});
