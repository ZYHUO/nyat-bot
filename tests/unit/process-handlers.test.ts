/**
 * 进程级 handler 行为契约（调用真实生产模块，不再复刻正则）。
 *
 *   · 已知沙盒控制流 → info（看得见，不报警）
 *   · 其他 unhandledRejection → error，进程继续
 *   · 其他 uncaughtException → error 后退出，交由 supervisor 重启
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createProcessHandlers, isSandboxControlFlow, SANDBOX_CONTROL_FLOW_RE } from '../../src/shared/process-handlers.js';

const logger = { info: vi.fn(), error: vi.fn() };

beforeEach(() => {
  logger.info.mockClear();
  logger.error.mockClear();
});

describe('isSandboxControlFlow', () => {
  it('① sendText_limit → 已知控制流', () => {
    expect(isSandboxControlFlow(new Error('sendText_limit:6'))).toBe(true);
  });

  it('② echo_self_text → 已知控制流', () => {
    expect(isSandboxControlFlow(new Error('echo_self_text'))).toBe(true);
  });

  it('③ sendText_non_string / banned_word / empty text → 已知控制流', () => {
    expect(isSandboxControlFlow(new Error('sendText_non_string: pass plain text only'))).toBe(true);
    expect(isSandboxControlFlow(new Error('banned_word:广告'))).toBe(true);
    expect(isSandboxControlFlow(new Error('empty text'))).toBe(true);
  });

  it('④ 真故障不是控制流', () => {
    expect(isSandboxControlFlow(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
    expect(isSandboxControlFlow(new Error('fetch failed'))).toBe(false);
    expect(isSandboxControlFlow(new Error('ECONNRESET'))).toBe(false);
  });

  it('⑤ 前缀不能滥杀：sendText_limitX 这种拼错不算', () => {
    expect(isSandboxControlFlow(new Error('sendText_limitX'))).toBe(false);
    expect(isSandboxControlFlow(new Error('empty text but not'))).toBe(false);
  });

  it('⑥ 非 Error 的 reason（字符串/对象）不炸', () => {
    expect(isSandboxControlFlow('sendText_limit:6')).toBe(true);
    expect(isSandboxControlFlow('boom')).toBe(false);
    expect(isSandboxControlFlow({ code: 1 })).toBe(false);
  });

  it('⑦ 正则表在模块作用域只定义一份', () => {
    expect(SANDBOX_CONTROL_FLOW_RE.length).toBeGreaterThanOrEqual(5);
  });
});

describe('createProcessHandlers', () => {
  it('① unhandledRejection：控制流 → info，不调 exit', () => {
    const exit = vi.fn();
    const h = createProcessHandlers({ logger, exit });
    h.unhandledRejection(new Error('sendText_limit:6'));
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it('② unhandledRejection：真故障 → error，不调 exit（进程继续）', () => {
    const exit = vi.fn();
    const h = createProcessHandlers({ logger, exit });
    h.unhandledRejection(new Error('fetch failed'));
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('non-fatal'));
    expect(exit).not.toHaveBeenCalled();
  });

  it('③ uncaughtException：控制流 → info，不调 exit', () => {
    const exit = vi.fn();
    const h = createProcessHandlers({ logger, exit });
    h.uncaughtException(new Error('echo_self_text'));
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('④ uncaughtException：未知异常 → error 后以 1 退出', () => {
    const exit = vi.fn();
    const h = createProcessHandlers({ logger, exit });
    h.uncaughtException(new Error('boom'));
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('⑤ 退出过程中再次异常不会重复退出', () => {
    const exit = vi.fn();
    const h = createProcessHandlers({ logger, exit });
    h.uncaughtException(new Error('first'));
    h.uncaughtException(new Error('second'));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('⑥ index.ts 真的接线到生产模块', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/index.ts', 'utf8');
    expect(src).toContain("createProcessHandlers({ logger })");
    expect(src).toContain("process.on('unhandledRejection', processHandlers.unhandledRejection)");
    expect(src).toContain("process.on('uncaughtException', processHandlers.uncaughtException)");
    expect(src).not.toContain('const SANDBOX_CONTROL_FLOW_RE');
  });
});
