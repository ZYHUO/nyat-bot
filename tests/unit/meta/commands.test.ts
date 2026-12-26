import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dispatchCommand: vi.fn(),
  tryMuteCommandIntercepts: vi.fn(),
  sendDirect: vi.fn(),
  getRecent: vi.fn(),
  addAssistant: vi.fn(),
  generateReply: vi.fn(),
  classifyBotMessage: vi.fn(),
}));

vi.mock('../../../src/env.js', () => ({
  env: () => ({
    BOT_CLASSIFIER_ENABLED: true,
    BOT_DENOISE_ENABLED: true,
  }),
}));
vi.mock('../../../src/bot/bot.js', () => ({ getBotUid: () => 99 }));
vi.mock('../../../src/pipeline/shared.js', () => ({ sender: { sendDirect: mocks.sendDirect } }));
vi.mock('../../../src/pipeline/stages/intercepts.js', () => ({
  dispatchCommand: mocks.dispatchCommand,
  tryMuteCommandIntercepts: mocks.tryMuteCommandIntercepts,
}));
vi.mock('../../../src/pipeline/context/manager.js', () => ({
  getRecent: mocks.getRecent,
  addAssistant: mocks.addAssistant,
}));
vi.mock('../../../src/pipeline/reply/reply.js', () => ({ generateReply: mocks.generateReply }));
vi.mock('../../../src/pipeline/timing/chat-runtime.js', () => ({ recordBotReply: vi.fn(async () => {}) }));
vi.mock('../../../src/tracking/social-needs.js', () => ({ markBotSpoke: vi.fn(async () => {}) }));
vi.mock('../../../src/tracking/bot-classifier.js', () => ({ classifyBotMessage: mocks.classifyBotMessage }));

import { parseOwnSlashCommand, silenceNonConversationalBot, tryMetaCommand } from '../../../src/meta/commands.js';
import type { FormattedMessage } from '../../../src/shared/types.js';

const baseMsg = (over: Partial<FormattedMessage> = {}): FormattedMessage => ({
  role: 'user',
  uid: 42,
  username: 'u',
  fullName: 'U',
  timestamp: 1,
  messageId: 7,
  textContent: 'hi',
  isForwarded: false,
  ...over,
});

describe('Meta commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRecent.mockResolvedValue([]);
    mocks.generateReply.mockResolvedValue({ replies: [{ replyContent: '签到成功', targetMessageId: 7 }], toolsUsed: [], toolExecutionFailed: false });
    mocks.sendDirect.mockResolvedValue({ messageId: 8 });
    mocks.dispatchCommand.mockResolvedValue(true);
  });

  it('parses only commands addressed to this bot', () => {
    expect(parseOwnSlashCommand('/cards', 'nyatbot')).toEqual({ cmd: '/cards', arg: '' });
    expect(parseOwnSlashCommand('/game@nyatbot dare', 'nyatbot')).toEqual({ cmd: '/game', arg: 'dare' });
    expect(parseOwnSlashCommand('/game@other dare', 'nyatbot')).toBeNull();
    expect(parseOwnSlashCommand('hello', 'nyatbot')).toBeNull();
  });

  it('dispatches known slash commands without legacy routing', async () => {
    const result = await tryMetaCommand(-100, baseMsg({ textContent: '/cards' }), { isDirect: true, botUsername: 'nyatbot' });
    expect(result).toBe('handled');
    expect(mocks.dispatchCommand).toHaveBeenCalledWith(-100, expect.anything(), '/cards', '');
  });

  it('consumes unknown slash commands silently', async () => {
    const result = await tryMetaCommand(-100, baseMsg({ textContent: '/unknown' }), { isDirect: true, botUsername: 'nyatbot' });
    expect(result).toBe('handled');
    expect(mocks.dispatchCommand).not.toHaveBeenCalled();
  });

  it('renders checkin in Meta and records the sent reply', async () => {
    const result = await tryMetaCommand(-100, baseMsg({ textContent: '/checkin' }), { isDirect: true, botUsername: 'nyatbot' });
    expect(result).toBe('handled');
    expect(mocks.generateReply).toHaveBeenCalledOnce();
    expect(mocks.sendDirect).toHaveBeenCalledWith(-100, '签到成功', 7);
    expect(mocks.addAssistant).toHaveBeenCalledWith(-100, { textContent: '签到成功', messageId: 8 }, undefined);
  });

  it('rejects checkin in DM before calling the model', async () => {
    const result = await tryMetaCommand(123, baseMsg({ textContent: '/checkin' }), { isDirect: true, botUsername: 'nyatbot' });
    expect(result).toBe('handled');
    expect(mocks.generateReply).not.toHaveBeenCalled();
    expect(mocks.sendDirect).toHaveBeenCalledWith(123, '签到和统计功能只在群里有效喵~', 7);
  });

  it('handles addressed natural-language checkin but ignores unaddressed group chatter', async () => {
    expect(await tryMetaCommand(-100, baseMsg({ textContent: '帮我签到' }), { isDirect: true, botUsername: 'nyatbot' })).toBe('handled');
    expect(mocks.generateReply).toHaveBeenCalledOnce();
    mocks.generateReply.mockClear();
    expect(await tryMetaCommand(-100, baseMsg({ textContent: '帮我签到' }), { isDirect: false, botUsername: 'nyatbot' })).toBe('continue');
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('silences non-conversational bots before Heart or Attention', async () => {
    mocks.classifyBotMessage.mockReturnValue('verify');
    const identity = { uid: 99, username: 'nyatbot', nicknames: [] };
    expect(await silenceNonConversationalBot(-100, baseMsg({ isBot: true, textContent: 'hello' }), identity)).toBe(true);
    expect(await silenceNonConversationalBot(-100, baseMsg({ isBot: true, textContent: '@nyatbot hello' }), identity)).toBe(true);
    expect(await silenceNonConversationalBot(-100, baseMsg({ isBot: true, textContent: 'ordinary' }), identity)).toBe(true);
  });
});
