import { beforeEach, describe, expect, it, vi } from 'vitest';

const envState = vi.hoisted(() => ({
  CODEACT_BANNED_WORDS: [] as string[],
  MASTER_UID: 1,
  SEMANTIC_DUP_ENABLED: false,
  GROUNDING_CHECK_ENABLED: false,
  SEND_GUARD_LAYERED_ENABLED: false,
  SEND_GUARD_LAYERED_CHAT_IDS: [] as number[],
  SEND_GUARD_LLM_TIMEOUT_MS: 1200,
  SEND_GUARD_LLM_SHADOW: false,
}));

const semantic = vi.hoisted(() => ({
  checkSemanticRepeat: vi.fn(),
}));

const recent = vi.hoisted(() => ({
  getRecent: vi.fn(async () => [] as Array<{ role: string; textContent: string; timestamp?: number }>),
}));

const sendMessage = vi.fn(async (..._args: unknown[]) => 1001);

vi.mock('../../../src/env.js', () => ({ env: () => envState }));
vi.mock('../../../src/shared/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/bot/sender/telegram.js', () => ({
  sendMessage: (...a: unknown[]) => sendMessage(...a),
  sendSticker: vi.fn(),
  reactToMessage: vi.fn(),
  sendChatAction: vi.fn(async () => {}),
}));
vi.mock('../../../src/pipeline/context/manager.js', () => ({
  getRecent: (...a: unknown[]) => recent.getRecent(...a),
  addAssistant: vi.fn(async () => {}),
}));
vi.mock('../../../src/meta/answered.js', () => ({
  markMessageAnswered: vi.fn(async () => {}),
  answeredTimestamps: vi.fn(async () => [] as number[]),
}));
vi.mock('../../../src/pipeline/reply/anti-repeat.js', () => ({
  checkNearDuplicate: vi.fn(async () => ({ isNearDuplicate: false, ratio: 0 })),
}));
vi.mock('../../../src/meta/timing-adapter.js', () => ({
  noteMetaBotReply: vi.fn(async () => {}),
}));
vi.mock('../../../src/memory/chroma.js', () => ({
  memorizeMessage: vi.fn(async () => {}),
  memorizeAcknowledgedDelivery: vi.fn(async () => {}),
  searchMemory: vi.fn(async () => []),
  searchMemoryByUser: vi.fn(async () => []),
}));
vi.mock('../../../src/subagent/semantic-dup.js', () => ({
  checkSemanticRepeat: (...a: unknown[]) => semantic.checkSemanticRepeat(...a),
  semanticRepeatError: () => '重复表达未发送：跟上一句几乎一样',
}));

const { createHostApi } = await import('../../../src/subagent/host-api.js');
const { resetMetrics, renderMetrics } = await import('../../../src/metrics/registry.js');

const CHAT = 1000000001;

function makeHost(maxTextSends = 3) {
  return createHostApi(CHAT, { maxTextSends, onEnd: () => {} });
}

function recentBotLine() {
  return [{ role: 'assistant', textContent: '上一句机器人说过的话', timestamp: Math.floor(Date.now() / 1000) }];
}

beforeEach(() => {
  vi.clearAllMocks();
  resetMetrics();
  Object.assign(envState, {
    SEMANTIC_DUP_ENABLED: false,
    GROUNDING_CHECK_ENABLED: false,
    SEND_GUARD_LAYERED_ENABLED: false,
    SEND_GUARD_LAYERED_CHAT_IDS: [],
    SEND_GUARD_LLM_TIMEOUT_MS: 1200,
    SEND_GUARD_LLM_SHADOW: false,
  });
  recent.getRecent.mockReset().mockResolvedValue([]);
  semantic.checkSemanticRepeat.mockReset().mockResolvedValue({ isRepeat: false, probability: 0.1 });
  sendMessage.mockReset().mockImplementation(async () => 1001 + sendMessage.mock.calls.length);
});

describe('S07 host sendText guard layering', () => {
  it('keeps the legacy path when the flag is OFF and records the rejection reason', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockResolvedValue({ isRepeat: true, probability: 0.95, collidedWith: '上一句' });

    const host = makeHost();
    await expect(host.telegram.sendText('第一句测试用的独特内容')).rejects.toThrow('重复表达未发送');
    expect(sendMessage).not.toHaveBeenCalled();
    const out = renderMetrics();
    expect(out).toContain('send_guard_rejected_total');
    expect(out).toContain('reason="near_dup"');
    expect(out).not.toContain('send_guard_llm_total');
  });

  it('fails open on LLM guard timeout when layered guard is enabled', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT];
    envState.SEND_GUARD_LLM_TIMEOUT_MS = 10;
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ isRepeat: true, probability: 0.95 }), 40);
    }));

    const host = makeHost();
    await host.telegram.sendText('第二句测试超时降级内容');
    expect(sendMessage).toHaveBeenCalledOnce();
    const out = renderMetrics();
    expect(out).toContain('send_guard_llm_total');
    expect(out).toContain('guard="semantic_dup"');
    expect(out).toContain('outcome="timeout"');
  });

  it('shadow mode logs a shadow block but still sends', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT];
    envState.SEND_GUARD_LLM_SHADOW = true;
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockResolvedValue({ isRepeat: true, probability: 0.95 });

    const host = makeHost();
    await host.telegram.sendText('第三句测试影子拦截内容');
    expect(sendMessage).toHaveBeenCalledOnce();
    const out = renderMetrics();
    expect(out).toContain('outcome="shadow_blocked"');
    expect(out).not.toContain('send_guard_rejected_total');
  });

  it('enforces a real block and records blocked outcome', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT];
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockResolvedValue({ isRepeat: true, probability: 0.95 });

    const host = makeHost();
    await expect(host.telegram.sendText('第四句测试真正拦截内容')).rejects.toThrow('重复表达未发送');
    expect(sendMessage).not.toHaveBeenCalled();
    const out = renderMetrics();
    expect(out).toContain('outcome="blocked"');
    expect(out).toContain('send_guard_rejected_total');
  });

  it('fails open when the LLM guard throws and records error outcome', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT];
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockRejectedValue(new Error('judge down'));

    const host = makeHost();
    await host.telegram.sendText('第五句测试异常放行内容');
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(renderMetrics()).toContain('outcome="error"');
  });

  it('does not apply layered behavior to chats outside the graylist', async () => {
    envState.SEMANTIC_DUP_ENABLED = true;
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT + 1];
    envState.SEND_GUARD_LLM_SHADOW = true;
    recent.getRecent.mockResolvedValue(recentBotLine());
    semantic.checkSemanticRepeat.mockResolvedValue({ isRepeat: true, probability: 0.95 });

    const host = makeHost();
    await expect(host.telegram.sendText('门外汉也能听懂的午后闲聊')).rejects.toThrow('重复表达未发送');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps hard guards synchronous/enforced even when shadow is ON', async () => {
    envState.SEND_GUARD_LAYERED_ENABLED = true;
    envState.SEND_GUARD_LAYERED_CHAT_IDS = [CHAT];
    envState.SEND_GUARD_LLM_SHADOW = true;

    const host = makeHost(0);
    await expect(host.telegram.sendText('第七句测试硬闸预算内容')).rejects.toThrow('sendText_limit:0');
    expect(sendMessage).not.toHaveBeenCalled();
    const out = renderMetrics();
    expect(out).toContain('reason="budget"');
  });
});
