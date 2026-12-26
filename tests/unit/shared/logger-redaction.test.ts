import { describe, expect, it } from 'vitest';
import {
  createLogger,
  redactLogObject,
  redactSecrets,
} from '../../../src/shared/logger.js';

/**
 * 审计 §3.4：默认日志不得落盘正文、密钥样式与工具输出。
 * 这里验证真实 pino 序列化（不是只看 formatter 对象），避免"函数对了但没接上"。
 */

function capture(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: {
      write(chunk: string): void {
        lines.push(chunk);
      },
    },
  });
  return { logger, lines };
}

describe('日志 redaction', () => {
  it('正文/原始输出/工具结果类字段默认替换为 [REDACTED]', () => {
    const redacted = redactLogObject({
      chatId: -100,
      text: '私聊正文',
      raw: '{"secret":"x"}',
      content: '模型输出',
      body: 'HTTP body',
      messages: [{ role: 'user', content: '用户原话' }],
      prompt: '系统提示',
      completion: '补全',
      response: '响应',
      reply: '回复',
      answer: '答案',
      output: '工具输出',
      textTail: '尾部正文',
      rawSnippet: '模型原始片段',
      toolOutput: '终端输出',
      toolResult: '工具结果',
    });
    for (const key of [
      'text', 'raw', 'content', 'body', 'messages', 'prompt', 'completion',
      'response', 'reply', 'answer', 'output', 'textTail', 'rawSnippet',
      'toolOutput', 'toolResult',
    ]) {
      expect(redacted[key], key).toBe('[REDACTED]');
    }
    expect(redacted['chatId']).toBe(-100);
  });

  it('嵌套对象与数组同样递归 redaction，正常字段保留', () => {
    const redacted = redactLogObject({
      ok: true,
      nested: { apiKey: 'sk-live-1234567890abcdef', body: '正文', keep: 7 },
      list: [{ authorization: 'Bearer abcdefghijklmnop', content: 'x' }],
    });
    expect(redacted['ok']).toBe(true);
    expect(redacted['nested']).toEqual({ apiKey: '[REDACTED]', body: '[REDACTED]', keep: 7 });
    expect(redacted['list']).toEqual([{ authorization: '[REDACTED]', content: '[REDACTED]' }]);
  });

  it('显式诊断键（diagPreview/diagPriorPreview/diagFullText）不被覆盖', () => {
    const redacted = redactLogObject({
      diagPreview: '可见预览',
      diagPriorPreview: '上一条',
      diagFullText: '完整文本',
    });
    expect(redacted['diagPreview']).toBe('可见预览');
    expect(redacted['diagPriorPreview']).toBe('上一条');
    expect(redacted['diagFullText']).toBe('完整文本');
  });

  it('字符串里的密钥样式被替换，正常中文不受影响', () => {
    expect(redactSecrets('普通聊天：今天天气不错喵')).toBe('普通聊天：今天天气不错喵');
    expect(redactSecrets('key=sk-live-1234567890abcdef done')).not.toContain('sk-live');
    expect(redactSecrets('123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQrr')).not.toContain('AAbbCCdd');
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).not.toContain('abcdefghijklmnop');
    expect(redactSecrets('x-api-key: abcdef1234567890')).not.toContain('abcdef1234567890');
  });

  it('Error 的 message/stack 里密钥被替换，错误类型保留', () => {
    const err = new Error('failed with sk-live-1234567890abcdef');
    const redacted = redactLogObject({ err, chatId: 1 });
    const out = redacted['err'] as Error;
    expect(out).toBeInstanceOf(Error);
    expect(out.message).not.toContain('sk-live');
    expect(out.message).toContain('[REDACTED]');
    expect(out.name).toBe('Error');
  });

  it('真实 pino 输出里正文与密钥不出现（序列化链路接对了）', () => {
    const { logger, lines } = capture();
    logger.info(
      {
        chatId: -100,
        text: '绝不能落盘的正文',
        nested: { apiKey: 'sk-live-1234567890abcdef' },
        note: 'header sk-live-zzzzzzzzzzzzzzzz',
        diagPreview: '诊断片段',
      },
      'host sendText',
    );
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).not.toContain('绝不能落盘的正文');
    expect(line).not.toContain('sk-live-1234567890abcdef');
    expect(line).not.toContain('sk-live-zzzzzzzzzzzzzzzz');
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed['text']).toBe('[REDACTED]');
    expect(parsed['diagPreview']).toBe('诊断片段');
    expect(parsed['chatId']).toBe(-100);
  });

  it('循环引用不会抛错', () => {
    const circular: Record<string, unknown> = { ok: 1 };
    circular['self'] = circular;
    const redacted = redactLogObject(circular);
    expect(redacted['ok']).toBe(1);
    expect(redacted['self']).toBe('[Circular]');
  });
});
