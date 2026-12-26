import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import {
  LEVEL_TTL_FALLBACK_SEC,
  LOG_LEVEL_KEY,
  clearDynamicLogLevel,
  logger,
  resolveDynamicLevel,
  setDynamicLogLevel,
  startDynamicLogLevel,
  type DynamicLogLevelRedis,
} from '../../../src/shared/logger.js';

/**
 * 不重启开 debug（round 85）——现在改成**可执行行为测试**。
 *
 * 旧版只 grep 源码字符串：它证明不了 TTL 真的写进 Redis、证明不了删键会
 * 回到 baseline、也证明不了 from 保存的是改前级别。审计 §3.4 要求把
 * TTL / 回退 / from / 首条日志全部覆盖成真实调用。
 */

function fakeRedis(initial: string | null = null): DynamicLogLevelRedis & {
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  peek: () => string | null;
} {
  let value = initial;
  return {
    get: vi.fn(async () => value),
    set: vi.fn(async (_key: string, next: string) => {
      value = next;
      return 'OK';
    }),
    del: vi.fn(async () => {
      value = null;
      return 1;
    }),
    peek: () => value,
  };
}

const originalLevel = logger.level;
const originalDynamic = process.env['LOG_LEVEL_DYNAMIC'];
const originalLogLevel = process.env['LOG_LEVEL'];

afterEach(() => {
  logger.level = originalLevel;
  if (originalDynamic === undefined) delete process.env['LOG_LEVEL_DYNAMIC'];
  else process.env['LOG_LEVEL_DYNAMIC'] = originalDynamic;
  if (originalLogLevel === undefined) delete process.env['LOG_LEVEL'];
  else process.env['LOG_LEVEL'] = originalLogLevel;
  vi.restoreAllMocks();
});

describe('resolveDynamicLevel 纯函数', () => {
  it('空值/缺失 → 回到 baseline', () => {
    expect(resolveDynamicLevel('', 'info', 'debug')).toBe('info');
    expect(resolveDynamicLevel(null, 'warn', 'debug')).toBe('warn');
    expect(resolveDynamicLevel(undefined, 'info', 'trace')).toBe('info');
  });

  it('合法值 → 切到该值（忽略大小写与空白）', () => {
    expect(resolveDynamicLevel('  DEBUG ', 'info', 'info')).toBe('debug');
    expect(resolveDynamicLevel('warn', 'info', 'debug')).toBe('warn');
  });

  it('非法值 → 保持当前级别，不把日志关掉', () => {
    expect(resolveDynamicLevel('verbose', 'info', 'debug')).toBe('debug');
    expect(resolveDynamicLevel('123', 'info', 'warn')).toBe('warn');
  });
});

describe('startDynamicLogLevel 行为', () => {
  it('① Redis 键值 debug → 轮询后真的改 logger.level，并记录 from/to', async () => {
    logger.level = 'info';
    const redis = fakeRedis('debug');
    // pino 的 setLevel 会重建所有级别方法（logger.warn = newFn），所以直接
    // spyOn(logger,'warn') 会被覆盖。这里包住 level setter：先让真实 setter
    // 重建方法，再装 spy，下一条 logger.warn 才会落到 spy 上。
    const warnSpy = vi.fn();
    let holder: unknown = logger;
    let realSet: ((this: unknown, next: string) => void) | undefined;
    while (holder && !realSet) {
      realSet = Object.getOwnPropertyDescriptor(holder, 'level')?.set as typeof realSet;
      holder = Object.getPrototypeOf(holder as object);
    }
    expect(realSet).toBeTypeOf('function');
    vi.spyOn(logger, 'level', 'set').mockImplementation((next: string) => {
      realSet!.call(logger, next);
      logger.warn = warnSpy as unknown as typeof logger.warn;
    });
    const handle = startDynamicLogLevel({
      redis,
      baseline: 'info',
      pollMs: 0,
      pollImmediately: false,
    });
    expect(handle).not.toBeNull();
    await handle!.poll();
    expect(redis.get).toHaveBeenCalledWith(LOG_LEVEL_KEY);
    expect(logger.level).toBe('debug');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [payload, msg] = warnSpy.mock.calls[0]!;
    expect(payload).toMatchObject({ from: 'info', to: 'debug' });
    expect(msg).toBe('log level changed (dynamic)');
    handle!.stop();
  });

  it('② 键被删除 → 回到 baseline（不能只进不退）', async () => {
    logger.level = 'info';
    const redis = fakeRedis('debug');
    const handle = startDynamicLogLevel({
      redis,
      baseline: 'warn',
      pollMs: 0,
      pollImmediately: false,
    })!;
    await handle.poll();
    expect(logger.level).toBe('debug');
    await redis.del(LOG_LEVEL_KEY);
    await handle.poll();
    expect(logger.level).toBe('warn');
    handle.stop();
  });

  it('③ 非法值被忽略：不会静默关闭日志', async () => {
    logger.level = 'info';
    const redis = fakeRedis('not-a-level');
    const handle = startDynamicLogLevel({
      redis,
      baseline: 'info',
      pollMs: 0,
      pollImmediately: false,
    })!;
    await handle.poll();
    expect(logger.level).toBe('info');
    handle.stop();
  });

  it('④ Redis 读失败不影响当前级别（不抛、不改）', async () => {
    logger.level = 'info';
    const redis = fakeRedis('debug');
    redis.get.mockRejectedValueOnce(new Error('redis down'));
    const handle = startDynamicLogLevel({
      redis,
      baseline: 'info',
      pollMs: 0,
      pollImmediately: false,
    })!;
    await expect(handle.poll()).resolves.toBeUndefined();
    expect(logger.level).toBe('info');
    handle.stop();
  });

  it('⑤ LOG_LEVEL_DYNAMIC 支持 false/0/no/off 关闭', () => {
    for (const value of ['false', '0', 'no', 'off', 'OFF']) {
      process.env['LOG_LEVEL_DYNAMIC'] = value;
      const redis = fakeRedis('debug');
      expect(startDynamicLogLevel({ redis, pollMs: 0 })).toBeNull();
      expect(redis.get).not.toHaveBeenCalled();
    }
  });

  it('⑥ stop() 之后不再应用 Redis 值', async () => {
    logger.level = 'info';
    const redis = fakeRedis('debug');
    const handle = startDynamicLogLevel({
      redis,
      baseline: 'info',
      pollMs: 0,
      pollImmediately: false,
    })!;
    handle.stop();
    await handle.poll();
    expect(logger.level).toBe('info');
  });

  it('⑦ 安装早于 index.ts 首条启动日志（顺序是契约）', () => {
    const source = fs.readFileSync('src/index.ts', 'utf8');
    const installAt = source.indexOf('startDynamicLogLevel();');
    const firstLogAt = source.indexOf("logger.info('xxb-ts starting…')");
    expect(installAt).toBeGreaterThan(-1);
    expect(firstLogAt).toBeGreaterThan(-1);
    expect(installAt).toBeLessThan(firstLogAt);
  });
});

describe('setDynamicLogLevel / clearDynamicLogLevel（TTL 封装）', () => {
  it('⑧ 写入 Redis 带 EX TTL，并立刻生效', async () => {
    logger.level = 'info';
    const redis = fakeRedis();
    await setDynamicLogLevel('debug', 3600, { redis });
    expect(redis.set).toHaveBeenCalledWith(LOG_LEVEL_KEY, 'debug', 'EX', 3600);
    expect(redis.peek()).toBe('debug');
    expect(logger.level).toBe('debug');
  });

  it('⑨ 默认 TTL 为 3600 秒', async () => {
    const redis = fakeRedis();
    await setDynamicLogLevel('warn', undefined, { redis });
    expect(redis.set).toHaveBeenCalledWith(LOG_LEVEL_KEY, 'warn', 'EX', LEVEL_TTL_FALLBACK_SEC);
  });

  it('⑩ 非法 level 或非正 TTL 直接拒绝，不写 Redis', async () => {
    const redis = fakeRedis();
    await expect(setDynamicLogLevel('verbose', 60, { redis })).rejects.toThrow('invalid log level');
    await expect(setDynamicLogLevel('debug', 0, { redis })).rejects.toThrow('invalid log level ttl');
    await expect(setDynamicLogLevel('debug', -5, { redis })).rejects.toThrow('invalid log level ttl');
    await expect(setDynamicLogLevel('debug', 1.5, { redis })).rejects.toThrow('invalid log level ttl');
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('⑪ clear 删除键并回到 baseline', async () => {
    process.env['LOG_LEVEL'] = 'warn';
    logger.level = 'debug';
    const redis = fakeRedis('debug');
    await clearDynamicLogLevel({ redis });
    expect(redis.del).toHaveBeenCalledWith(LOG_LEVEL_KEY);
    expect(logger.level).toBe('warn');
  });
});
