import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHelpText } from '../../../src/bot/handlers/help.js';

const state = vi.hoisted(() => ({ enabled: false }));
vi.mock('../../../src/env.js', () => ({ env: () => ({ PLUGIN_SYSTEM_ENABLED: state.enabled }) }));
vi.mock('../../../src/pipeline/tools/registry.js', () => ({ listLoadedSkillNames: () => [] }));

beforeEach(() => { state.enabled = false; });

describe('plugin help visibility', () => {
  it('does not advertise plugin natural-language help while the plugin system is disabled', async () => {
    expect(await buildHelpText()).not.toContain('查看插件市场');
    expect(await buildHelpText(true)).not.toContain('查看插件市场');
  });

  it('advertises natural-language plugin help without slash commands when enabled', async () => {
    state.enabled = true;
    expect(await buildHelpText()).toContain('查看插件市场');
    expect(await buildHelpText()).not.toContain('/plugins');
    expect(await buildHelpText(true)).toContain('查看插件市场');
  });
});
