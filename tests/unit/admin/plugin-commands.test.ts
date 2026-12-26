import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Update } from 'grammy/types';
import { defaultIsAdmin, parsePluginCommand, tryHandlePluginCommand, type PluginCommandDeps } from '../../../src/admin/plugin-commands.js';

const mockEnv = vi.hoisted(() => ({
  PLUGIN_SYSTEM_ENABLED: true, PLUGIN_MARKET_INDEX_URL: 'https://market.example.test/index.json',
  MASTER_UID: 100, MASTER_UID_EXTRA: [200], PLUGIN_ADMIN_UIDS: [] as number[],
}));
vi.mock('../../../src/env.js', () => ({ env: () => mockEnv }));

beforeEach(() => {
  mockEnv.MASTER_UID = 100;
  mockEnv.MASTER_UID_EXTRA = [200];
  mockEnv.PLUGIN_ADMIN_UIDS = [];
});

function update(text: string, overrides: Record<string, unknown> = {}): Update {
  return {
    message: {
      message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 100, type: 'private' },
      from: { id: 100, is_bot: false, first_name: 'Owner' }, text,
      ...overrides,
    },
  } as Update;
}

function deps(overrides: Partial<PluginCommandDeps> = {}): PluginCommandDeps {
  return {
    manager: {
      searchMarket: vi.fn(async () => []),
      getMarketEntry: vi.fn(async () => ({ id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: 'Demo plugin', kinds: ['skill'], permissions: ['skill'] })),
      install: vi.fn(async () => ({ id: 'demo-plugin', version: '1.0.0', enabled: true, installedAt: 1, bundleSha256: 'a'.repeat(64) })),
      update: vi.fn(async () => ({ id: 'demo-plugin', version: '1.1.0', enabled: true, installedAt: 1, bundleSha256: 'a'.repeat(64) })),
      uninstall: vi.fn(async () => true),
      setEnabled: vi.fn(async () => true),
      listInstalled: vi.fn(async () => []),
      listUpdates: vi.fn(async () => []),
      importFile: vi.fn(async () => ({ id: 'demo-mod', version: '1.0.0', enabled: true, installedAt: 1, bundleSha256: 'a'.repeat(64) })),
    } as unknown as PluginCommandDeps['manager'],
    reload: vi.fn(async () => undefined),
    send: vi.fn(async () => 1),
    isAdmin: vi.fn(() => true),
    now: () => Date.now(),
    ...overrides,
  };
}

describe('plugin command parsing', () => {
  it('uses natural language only and ignores slash commands', () => {
    expect(parsePluginCommand('/plugins market weather')).toBeNull();
    expect(parsePluginCommand('/plugins install demo-plugin')).toBeNull();
    expect(parsePluginCommand('有什么插件')).toEqual({ action: 'market', query: '' });
    expect(parsePluginCommand('看看有哪些插件')).toEqual({ action: 'market', query: '' });
    expect(parsePluginCommand('查有什么插件')).toEqual({ action: 'market', query: '' });
    expect(parsePluginCommand('查看插件市场 天气')).toEqual({ action: 'market', query: '天气' });
    expect(parsePluginCommand('请帮我查看插件市场。')).toEqual({ action: 'market', query: '' });
    expect(parsePluginCommand('搜索插件 天气')).toEqual({ action: 'market', query: '天气' });
    expect(parsePluginCommand('打开市场')).toBeNull();
    expect(parsePluginCommand('查看市场')).toBeNull();
    expect(parsePluginCommand('浏览市场')).toBeNull();
    expect(parsePluginCommand('安装插件 demo-plugin')).toEqual({ action: 'install', id: 'demo-plugin' });
    expect(parsePluginCommand('帮我安装插件 demo-plugin')).toEqual({ action: 'install', id: 'demo-plugin' });
    expect(parsePluginCommand('把 demo-plugin 插件安装上')).toEqual({ action: 'install', id: 'demo-plugin' });
    expect(parsePluginCommand('查看已安装插件')).toEqual({ action: 'installed' });
    expect(parsePluginCommand('检查插件更新')).toEqual({ action: 'updates' });
    expect(parsePluginCommand('查看插件详情 demo-plugin')).toEqual({ action: 'details', id: 'demo-plugin' });
    expect(parsePluginCommand('更新插件 demo-plugin')).toEqual({ action: 'update', id: 'demo-plugin' });
    expect(parsePluginCommand('卸载插件 demo-plugin')).toEqual({ action: 'uninstall', id: 'demo-plugin' });
    expect(parsePluginCommand('启用插件 demo-plugin')).toEqual({ action: 'enable', id: 'demo-plugin' });
    expect(parsePluginCommand('禁用插件 demo-plugin')).toEqual({ action: 'disable', id: 'demo-plugin' });
    expect(parsePluginCommand('插件帮助')).toEqual({ action: 'help' });
    expect(parsePluginCommand('有什么 mod')).toEqual({ action: 'market', query: '' });
    expect(parsePluginCommand('搜索 mod 天气')).toEqual({ action: 'market', query: '天气' });
    expect(parsePluginCommand('安装 mod demo-mod')).toEqual({ action: 'install', id: 'demo-mod' });
    expect(parsePluginCommand('查看已安装 mod')).toEqual({ action: 'installed' });
    expect(parsePluginCommand('导入 mod /opt/nyatbot/mods/demo.mod.json')).toEqual({ action: 'import', source: '/opt/nyatbot/mods/demo.mod.json' });
    expect(parsePluginCommand('普通聊天')).toBeNull();
  });
});

describe('plugin admin command boundary', () => {
  it('authorizes only the primary owner unless a dedicated plugin admin is configured', () => {
    expect(defaultIsAdmin(update('查看已安装插件'))).toBe(true);
    const extraMaster = update('查看已安装插件', {
      chat: { id: 200, type: 'private' }, from: { id: 200, is_bot: false, first_name: 'Extra' },
    });
    expect(defaultIsAdmin(extraMaster)).toBe(false);
    mockEnv.PLUGIN_ADMIN_UIDS = [200];
    expect(defaultIsAdmin(extraMaster)).toBe(true);
  });

  it('lets an authenticated admin browse and install, then hot-reloads tools', async () => {
    const d = deps();
    expect(await tryHandlePluginCommand(update('安装插件 demo-plugin'), d)).toBe(true);
    expect(d.manager.install).toHaveBeenCalledWith('demo-plugin');
    expect(d.reload).toHaveBeenCalledOnce();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('已安装'), 1);
  });

  it('imports a local mod through the same admin and hot-reload boundary', async () => {
    const d = deps();
    expect(await tryHandlePluginCommand(update('导入 mod /opt/nyatbot/mods/demo.mod.json'), d)).toBe(true);
    expect(d.manager.importFile).toHaveBeenCalledWith('/opt/nyatbot/mods/demo.mod.json');
    expect(d.reload).toHaveBeenCalledOnce();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('已导入 demo-mod'), 1);
  });

  it('consumes recognized commands from non-admins without calling the manager', async () => {
    const d = deps({ isAdmin: vi.fn(() => false) });
    expect(await tryHandlePluginCommand(update('安装插件 demo-plugin'), d)).toBe(true);
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('主人或管理员'), 1);
  });

  it('fails closed when the admin identity check throws', async () => {
    const d = deps({ isAdmin: vi.fn(() => { throw new Error('corrupt identity'); }) });
    const request = update('安装插件 demo-plugin', { chat: { id: 300, type: 'private' }, from: { id: 300, is_bot: false, first_name: 'Owner' } });
    await expect(tryHandlePluginCommand(request, d)).resolves.toBe(true);
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(300, expect.stringContaining('主人或管理员'), 1);
  });

  it('rate-limits repeated non-admin denial replies', async () => {
    let now = Date.now();
    const d = deps({ isAdmin: vi.fn(() => false), now: () => now });
    const request = update('安装插件 demo-plugin', { chat: { id: 200, type: 'private' }, from: { id: 200, is_bot: false, first_name: 'Other' } });
    await tryHandlePluginCommand(request, d);
    await tryHandlePluginCommand(request, d);
    expect(d.send).toHaveBeenCalledOnce();
    now += 31_000;
    await tryHandlePluginCommand(request, d);
    expect(d.send).toHaveBeenCalledTimes(2);
  });

  it('rejects forwarded, edited, group and stale admin requests', async () => {
    const d = deps();
    const candidates = [
      update('安装插件 demo-plugin', { forward_origin: { type: 'hidden_user' } }),
      update('安装插件 demo-plugin', { chat: { id: -100, type: 'group' } }),
      update('安装插件 demo-plugin', { date: Math.floor(Date.now() / 1000) - 301 }),
    ];
    for (const candidate of candidates) expect(await tryHandlePluginCommand(candidate, d)).toBe(true);
    expect(d.manager.install).not.toHaveBeenCalled();
  });

  it('renders market results and safe failures', async () => {
    const d = deps();
    d.manager.searchMarket = vi.fn(async () => [{ id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: 'Demo plugin' } as never]);
    await tryHandlePluginCommand(update('查看插件市场'), d);
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('demo-plugin'), 1);
    d.manager.install = vi.fn(async () => { throw new Error('plugin_not_in_market'); });
    await tryHandlePluginCommand(update('安装插件 missing'), d);
    expect(d.send).toHaveBeenLastCalledWith(100, expect.stringContaining('市场里没有'), 1);
  });

  it('lists available plugin updates without mutating state', async () => {
    const d = deps();
    d.manager.listUpdates = vi.fn(async () => [{ id: 'demo-plugin', installedVersion: '1.0.0', marketVersion: '1.1.0' }]);
    await tryHandlePluginCommand(update('检查插件更新'), d);
    expect(d.manager.listUpdates).toHaveBeenCalledOnce();
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.reload).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('1.0.0 → 1.1.0'), 1);
  });

  it('updates one installed plugin and hot-reloads tools', async () => {
    const d = deps();
    await tryHandlePluginCommand(update('更新插件 demo-plugin'), d);
    expect(d.manager.update).toHaveBeenCalledWith('demo-plugin');
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.reload).toHaveBeenCalledOnce();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('已更新 demo-plugin v1.1.0'), 1);
  });

  it('does not install a missing plugin when asked to update it', async () => {
    const d = deps();
    d.manager.update = vi.fn(async () => { throw new Error('plugin_not_installed'); });
    await tryHandlePluginCommand(update('更新插件 missing-plugin'), d);
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.reload).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('还没有安装'), 1);
  });

  it('reports update failures without claiming the installed plugin is absent', async () => {
    const d = deps();
    d.manager.update = vi.fn(async () => { throw new Error('plugin_package_hash_mismatch'); });
    await tryHandlePluginCommand(update('更新插件 demo-plugin'), d);
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('已保留当前版本'), 1);
    expect(d.send).not.toHaveBeenCalledWith(100, expect.stringContaining('未安装'), 1);
  });

  it('renders plugin details without mutating or reloading', async () => {
    const d = deps();
    await tryHandlePluginCommand(update('查看插件详情 demo-plugin'), d);
    expect(d.manager.getMarketEntry).toHaveBeenCalledWith('demo-plugin');
    expect(d.manager.install).not.toHaveBeenCalled();
    expect(d.reload).not.toHaveBeenCalled();
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('Demo plugin'), 1);
  });

  it('caps large market listings below transport limits', async () => {
    const d = deps();
    d.manager.searchMarket = vi.fn(async () => Array.from({ length: 500 }, (_, index) => ({
      id: `plugin-${index}`, name: '😀'.repeat(80), version: '1.0.0', description: '😀'.repeat(500),
    })) as never);
    await tryHandlePluginCommand(update('查看插件市场'), d);
    const text = vi.mocked(d.send).mock.calls[0]![1];
    expect(Buffer.byteLength(JSON.stringify(text), 'utf8')).toBeLessThan(96 * 1024);
    expect(text).toContain('仅显示前');
  });

  it('strips control characters from market listings', async () => {
    const d = deps();
    d.manager.searchMarket = vi.fn(async () => Array.from({ length: 50 }, (_, index) => ({
      id: `plugin-${index}`, name: '\x00'.repeat(80), version: '1.0.0', description: '\x00'.repeat(500),
    })) as never);
    await tryHandlePluginCommand(update('查看插件市场'), d);
    const text = vi.mocked(d.send).mock.calls[0]![1];
    expect(text).not.toContain('\x00');
    expect(Buffer.byteLength(JSON.stringify(text), 'utf8')).toBeLessThan(96 * 1024);
  });

  it('neutralizes markdown formatting in untrusted plugin metadata', async () => {
    const d = deps();
    d.manager.searchMarket = vi.fn(async () => [{
      id: 'demo-plugin', name: '**bold**', version: '1.0.0', description: '||spoiler|| `code` [link](https://evil.test)',
    }] as never);
    await tryHandlePluginCommand(update('查看插件市场'), d);
    const text = vi.mocked(d.send).mock.calls[0]![1];
    expect(text).not.toContain('**bold**');
    expect(text).not.toContain('||spoiler||');
    expect(text).not.toContain('`code`');
    expect(text).not.toContain('[link]');
  });

  it('strips Unicode line and format controls from market listings', async () => {
    const d = deps();
    const controls = String.fromCharCode(0x2028, 0x2029, 0x85, 0x202e);
    d.manager.searchMarket = vi.fn(async () => [{
      id: 'demo-plugin', name: `A${controls}B`, version: '1.0.0', description: `C${controls}D`,
    }]) as never;
    await tryHandlePluginCommand(update('查看插件市场'), d);
    const text = vi.mocked(d.send).mock.calls[0]![1];
    for (const char of controls) expect(text).not.toContain(char);
  });

  it('reports saved state separately when hot reload fails', async () => {
    const d = deps({ reload: vi.fn(async () => { throw new Error('reload failed'); }) });
    await tryHandlePluginCommand(update('安装插件 demo-plugin'), d);
    expect(d.send).toHaveBeenCalledWith(100, expect.stringContaining('状态已保存'), 1);
    expect(d.send).not.toHaveBeenCalledWith(100, expect.stringContaining('状态未确认'), 1);
  });

  it('does not break ingress when the command reply cannot be sent', async () => {
    const send = vi.fn(async () => { throw new Error('send failed'); });
    const d = deps({ send });
    await expect(tryHandlePluginCommand(update('查看已安装插件'), d)).resolves.toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not treat ordinary conversation as a plugin command', async () => {
    const d = deps();
    expect(await tryHandlePluginCommand(update('今天天气不错'), d)).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });
});
