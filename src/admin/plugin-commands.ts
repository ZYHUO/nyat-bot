import type { Update } from 'grammy/types';
import { env } from '../env.js';
import { logger } from '../shared/logger.js';
import { isOneBotOwner } from '../platform/owner-context.js';
import { isPlatformInternalId } from '../platform/identity-store.js';
import { resolveConversationScope } from '../shared/privacy-scope.js';
import { getModManager } from '../plugins/index.js';
import type { ModManager } from '../plugins/mods-manager.js';
import { publishPluginRevision } from '../plugins/revision.js';

export type PluginCommand =
  | { action: 'market'; query: string }
  | { action: 'installed' }
  | { action: 'updates' }
  | { action: 'details'; id: string }
  | { action: 'install' | 'update' | 'uninstall' | 'enable' | 'disable'; id: string }
  | { action: 'import'; source: string }
  | { action: 'help' };

export interface PluginCommandDeps {
  manager: Pick<ModManager, 'searchMarket' | 'getMarketEntry' | 'listUpdates' | 'install' | 'update' | 'uninstall' | 'setEnabled' | 'listInstalled' | 'importFile'>;
  reload: () => Promise<void>;
  send: (chatId: number, text: string, replyTo: number) => Promise<unknown>;
  isAdmin: (update: Update) => boolean;
  now: () => number;
}

const ACTION_BY_WORD: Record<string, 'install' | 'update' | 'uninstall' | 'enable' | 'disable'> = {
  安装: 'install', 更新: 'update', 升级: 'update', 卸载: 'uninstall', 启用: 'enable', 禁用: 'disable',
};
const HELP = '可以直接说“有什么 mod”“搜索 mod 天气”“查看 mod 详情 编号”“安装 mod 编号”“检查 mod 更新”“更新 mod 编号”“查看已安装 mod”“卸载 mod 编号”“启用/禁用 mod 编号”“导入 mod /路径/到/mod.json”。旧“插件”说法仍兼容。只有主人或管理员能操作。';
const DENIAL_REPLY_COOLDOWN_MS = 30_000;
const denialReplies = new Map<string, number>();

export function parsePluginCommand(raw: string): PluginCommand | null {
  const text = raw.trim().replace(/[。！？!?；;，,]+$/u, '').trim();
  if (!text || text.startsWith('/')) return null;
  const prefix = '(?:(?:请|麻烦)\\s*)?(?:帮我\\s*|给我\\s*)?';
  const kind = '(?:插件|mods?|模组)';
  if (new RegExp(`^${prefix}(?:看看\\s*|查一下\\s*|查询\\s*|查看\\s*|查\\s*)?(?:有什么|有哪些|什么|哪些)\\s*${kind}$`, 'iu').test(text)
    || new RegExp(`^${prefix}${kind}\\s*列表$`, 'iu').test(text)) return { action: 'market', query: '' };
  let match = new RegExp(`^${prefix}(?:查看|浏览|打开)\\s*${kind}\\s*市场(?:\\s+([\\s\\S]+))?$`, 'iu').exec(text);
  if (match) return { action: 'market', query: (match[1] ?? '').trim() };
  match = new RegExp(`^${prefix}(?:搜索|找)\\s*${kind}\\s*([\\s\\S]+)$`, 'iu').exec(text);
  if (match) return { action: 'market', query: match[1]!.trim() };
  match = new RegExp(`^${prefix}(?:查看|列出)\\s*(?:已安装(?:的)?\\s*)?${kind}$`, 'iu').exec(text);
  if (match) return { action: 'installed' };
  if (new RegExp(`^${prefix}(?:检查|查看|查询)?\\s*${kind}\\s*(?:更新|升级)$`, 'iu').test(text)) return { action: 'updates' };
  match = new RegExp(`^${prefix}(?:查看|看看)\\s*${kind}\\s*详情\\s*(?:编号\\s*)?([a-z0-9][a-z0-9-]*)$`, 'iu').exec(text);
  if (match) return { action: 'details', id: match[1]! };
  match = new RegExp(`^${prefix}(安装|更新|升级|卸载|启用|禁用)\\s*${kind}\\s*(?:编号\\s*)?([a-z0-9][a-z0-9-]*)$`, 'iu').exec(text);
  if (match) return { action: ACTION_BY_WORD[match[1]!]!, id: match[2]! };
  match = new RegExp(`^${prefix}把\\s*([a-z0-9][a-z0-9-]*)\\s*${kind}\\s*(安装|更新|升级|卸载|启用|禁用)(?:上)?$`, 'iu').exec(text);
  if (match) return { action: ACTION_BY_WORD[match[2]!]!, id: match[1]! };
  match = new RegExp(`^${prefix}(安装|更新|升级|卸载|启用|禁用)\\s*([a-z0-9][a-z0-9-]*)\\s*${kind}$`, 'iu').exec(text);
  if (match) return { action: ACTION_BY_WORD[match[1]!]!, id: match[2]! };
  match = new RegExp(`^${prefix}(?:导入|安装本地)\\s*${kind}\\s+(.+)$`, 'iu').exec(text);
  if (match) return { action: 'import', source: match[1]!.trim() };
  if (new RegExp(`^${prefix}(?:${kind}|mods?系统)(?:帮助|怎么用|说明)$`, 'iu').test(text)) return { action: 'help' };
  return null;
}

function authenticatedUpdate(update: Update, now: number): Update['message'] | null {
  const message = update.message;
  if (!message || update.edited_message || message.chat.type !== 'private' || message.chat.id <= 0
    || !Number.isSafeInteger(message.chat.id) || !message.from || message.from.id !== message.chat.id
    || message.from.is_bot || message.sender_chat || message.forward_origin || message.via_bot
    || message.is_automatic_forward || !Number.isSafeInteger(message.message_id) || message.message_id <= 0) return null;
  const fields = message as unknown as Record<string, unknown>;
  if (['forward_from', 'forward_from_chat', 'forward_sender_name', 'forward_date', 'via_business_bot',
    'sender_business_bot', 'business_connection_id'].some(key => fields[key] !== undefined)) return null;
  const age = now / 1000 - message.date;
  if (!Number.isFinite(age) || age < -30 || age > 300) return null;
  return message;
}

export function defaultIsAdmin(update: Update): boolean {
  const message = authenticatedUpdate(update, Date.now());
  if (!message?.from) return false;
  const scope = resolveConversationScope(message.chat.id);
  if (!scope) return false;
  if (scope.platform === 'qq') return isOneBotOwner(message.chat.id, message.from.id);
  const config = env();
  return !isPlatformInternalId(message.from.id)
    && (message.from.id === config.MASTER_UID || config.PLUGIN_ADMIN_UIDS.includes(message.from.id));
}

function defaultDeps(): PluginCommandDeps {
  return {
    manager: getModManager(),
    reload: async () => {
      await publishPluginRevision();
      await import('../pipeline/tools/registry.js').then(module => module.reloadSkills());
    },
    send: async (chatId, text, replyTo) => {
      const { sendMessage } = await import('../bot/sender/telegram.js');
      return sendMessage(chatId, text, replyTo, undefined, { dedupPart: { anchorMessageId: replyTo, index: 0 } });
    },
    isAdmin: defaultIsAdmin,
    now: Date.now,
  };
}

const MAX_PLUGIN_LIST_JSON_BYTES = 64 * 1024;

function safeListText(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/gu, ' ');
}

function safeMetadataText(value: string): string {
  return safeListText(value).replace(/[`*_~|\[\]()>#]/g, ' ');
}

function renderBoundedList(header: string, rows: string[], empty: string, hint: string): string {
  if (!rows.length) return empty;
  const lines = [header];
  for (const row of rows.slice(0, 100)) {
    const candidate = [...lines, row].join('\n');
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_PLUGIN_LIST_JSON_BYTES - 512) break;
    lines.push(row);
  }
  const shown = lines.length - 1;
  const suffix = shown < rows.length ? `\n仅显示前 ${shown} 项${hint}` : '';
  return lines.join('\n') + suffix;
}

function renderMarket(entries: Awaited<ReturnType<PluginCommandDeps['manager']['searchMarket']>>): string {
  return renderBoundedList(
    'Mod 市场（回复“安装 mod 编号”即可安装）：',
    entries.map(entry => `${safeListText(entry.id)} v${safeListText(entry.version)}｜${safeMetadataText(entry.name)}｜${safeMetadataText(entry.description)}`),
    'Mod 市场里没有匹配的模组喵~',
    '，请用关键词缩小范围。',
  );
}

function renderDetails(entry: Awaited<ReturnType<PluginCommandDeps['manager']['getMarketEntry']>>): string {
  const kinds = entry.kinds.map(kind => kind === 'skill' ? 'Skill' : 'MCP').join(' + ');
  return [
    'Mod 详情：',
    `编号：${safeListText(entry.id)}`,
    `名称：${safeMetadataText(entry.name)}`,
    `版本：${safeListText(entry.version)}`,
    `作者：${safeMetadataText(entry.author ?? '未注明')}`,
    `类型：${safeListText(kinds)}`,
    `简介：${safeMetadataText(entry.description)}`,
    `回复“安装 mod ${entry.id}”即可安装。`,
  ].join('\n');
}

async function renderInstalled(manager: PluginCommandDeps['manager']): Promise<string> {
  const installed = await manager.listInstalled();
  return renderBoundedList(
    '已安装 Mod：',
    installed.map(({ manifest, state }) => `${safeListText(manifest.id)} v${safeListText(manifest.version)}｜${state.enabled ? '已启用' : '已禁用'}｜${safeMetadataText(manifest.name)}`),
    '还没有安装 Mod 喵~',
    '。',
  );
}

function renderUpdates(updates: Awaited<ReturnType<PluginCommandDeps['manager']['listUpdates']>>): string {
  return renderBoundedList(
    '可更新 Mod：',
    updates.map(update => `${safeListText(update.id)}｜${safeListText(update.installedVersion)} → ${safeListText(update.marketVersion)}`),
    '所有 Mod 都已是最新版本喵~',
    '。',
  );
}

function updateFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('not_installed')) return '这个 Mod 还没有安装，未更新。';
  if (message.includes('update_unavailable')) return 'Mod 市场没有更新版本，已保留当前版本。';
  if (message.includes('not_in_market')) return 'Mod 市场里没有这个编号，已保留当前版本。';
  if (message.includes('hash_mismatch') || message.includes('package_invalid') || message.includes('mod_manifest_invalid')
    || message.includes('package_too_large') || message.includes('skill_name_reserved')) {
    return 'Mod 更新校验失败，已保留当前版本。';
  }
  if (message.includes('market') || message.includes('package_https')) return 'Mod 市场暂不可用，已保留当前版本。';
  return 'Mod 更新失败，已保留当前版本；状态未确认。';
}

function failureText(error: unknown, action: PluginCommand['action']): string {
  if (action === 'update') return updateFailureText(error);
  const message = error instanceof Error ? error.message : '';
  if (message.includes('not_in_market')) return 'Mod 市场里没有这个编号，未安装。';
  if (message.includes('hash_mismatch') || message.includes('package_invalid') || message.includes('mod_manifest_invalid')) return 'Mod 包校验失败，未安装。';
  if (message.includes('package_too_large')) return 'Mod 包过大，未安装。';
  if (message.includes('skill_name_reserved')) return 'Mod 与现有工具重名，未安装。';
  if (message.includes('market') || message.includes('package_https')) return 'Mod 市场暂不可用或配置不正确，请稍后再试。';
  return 'Mod 操作失败，状态未确认；没有自动重试。';
}

async function reply(deps: PluginCommandDeps, chatId: number, text: string, messageId: number): Promise<void> {
  try { await deps.send(chatId, text, messageId); }
  catch (error) { logger.warn({ chatId, err: error }, 'Plugin command reply could not be confirmed'); }
}

async function reloadTools(deps: PluginCommandDeps, chatId: number, messageId: number): Promise<boolean> {
  try { await deps.reload(); return true; }
  catch {
    await reply(deps, chatId, '插件状态已保存，但工具热重载失败；请稍后重试或重启服务。', messageId);
    return false;
  }
}

export async function tryHandlePluginCommand(update: Update, provided?: PluginCommandDeps): Promise<boolean> {
  if (!env().MODS_SYSTEM_ENABLED && !env().PLUGIN_SYSTEM_ENABLED) return false;
  const message = update.message;
  const text = message?.text ?? '';
  const command = parsePluginCommand(text);
  if (!command) return false;
  const deps = provided ?? defaultDeps();
  const now = deps.now();
  const authenticated = authenticatedUpdate(update, now);
  if (!authenticated) return true;
  let authorized = false;
  try { authorized = deps.isAdmin(update); }
  catch (error) { logger.warn({ err: error, chatId: authenticated.chat.id }, 'Plugin admin identity check failed; denying command'); }
  if (!authorized) {
    const key = `${authenticated.chat.id}:${authenticated.from?.id ?? 0}`;
    const previous = denialReplies.get(key) ?? 0;
    if (now - previous >= DENIAL_REPLY_COOLDOWN_MS) {
      denialReplies.set(key, now);
      if (denialReplies.size > 1000) denialReplies.delete(denialReplies.keys().next().value!);
      await reply(deps, authenticated.chat.id, '这个只有主人或管理员能用喵~', authenticated.message_id);
    }
    return true;
  }
  try {
    if (command.action === 'help') {
      await reply(deps, authenticated.chat.id, HELP, authenticated.message_id);
    } else if (command.action === 'market') {
      await reply(deps, authenticated.chat.id, renderMarket(await deps.manager.searchMarket(command.query)), authenticated.message_id);
    } else if (command.action === 'installed') {
      await reply(deps, authenticated.chat.id, await renderInstalled(deps.manager), authenticated.message_id);
    } else if (command.action === 'updates') {
      await reply(deps, authenticated.chat.id, renderUpdates(await deps.manager.listUpdates()), authenticated.message_id);
    } else if (command.action === 'details') {
      await reply(deps, authenticated.chat.id, renderDetails(await deps.manager.getMarketEntry(command.id)), authenticated.message_id);
    } else if (command.action === 'import') {
      const record = await deps.manager.importFile(command.source);
      if (await reloadTools(deps, authenticated.chat.id, authenticated.message_id)) {
        await reply(deps, authenticated.chat.id, `已导入 ${record.id} v${record.version}，工具已热重载。`, authenticated.message_id);
      }
    } else if (command.action === 'install' || command.action === 'update') {
      const record = command.action === 'install'
        ? await deps.manager.install(command.id)
        : await deps.manager.update(command.id);
      if (await reloadTools(deps, authenticated.chat.id, authenticated.message_id)) {
        await reply(deps, authenticated.chat.id, `已${command.action === 'install' ? '安装' : '更新'} ${record.id} v${record.version}，工具已热重载。`, authenticated.message_id);
      }
    } else if (command.action === 'uninstall') {
      const removed = await deps.manager.uninstall(command.id);
      if (!removed) await reply(deps, authenticated.chat.id, '没有找到这个已安装插件。', authenticated.message_id);
      else {
        if (await reloadTools(deps, authenticated.chat.id, authenticated.message_id)) {
          await reply(deps, authenticated.chat.id, `已卸载 ${command.id}，工具已热重载。`, authenticated.message_id);
        }
      }
    } else {
      const changed = await deps.manager.setEnabled(command.id, command.action === 'enable');
      if (!changed) await reply(deps, authenticated.chat.id, '没有找到这个已安装插件。', authenticated.message_id);
      else {
        if (await reloadTools(deps, authenticated.chat.id, authenticated.message_id)) {
          await reply(deps, authenticated.chat.id, `已${command.action === 'enable' ? '启用' : '禁用'} ${command.id}，工具已热重载。`, authenticated.message_id);
        }
      }
    }
    logger.info({ chatId: authenticated.chat.id, action: command.action, id: 'id' in command ? command.id : undefined }, 'Plugin command completed');
  } catch (error) {
    logger.warn({ chatId: authenticated.chat.id, action: command.action, err: error }, 'Plugin command failed');
    await reply(deps, authenticated.chat.id, failureText(error, command.action), authenticated.message_id);
  }
  return true;
}

export const tryHandleModCommand = tryHandlePluginCommand;
