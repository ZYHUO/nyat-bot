import { describe, it, expect } from 'vitest';
import { segmentReply } from '../../../src/pipeline/reply/segmenter.js';
import { planQQTextBubbles } from '../../../src/subagent/qq-delivery-policy.js';

describe('half-width punctuation segmentation', () => {
  it('splits at English periods (the gap this change closes)', () => {
    const text = 'aa.bb.cc.dd.ee';
    let sawSplit = false;
    for (let i = 0; i < 60 && !sawSplit; i++) {
      const { segments } = segmentReply(text, { periodDropRate: 0 });
      if (segments.length > 1) sawSplit = true;
      // 未合并的段会丢尾部分隔符（既有行为，气泡场景自然）；只要求内容不丢
      expect(segments.join('').replace(/[.,\s]/g, '')).toBe('aabbccddee');
    }
    expect(sawSplit).toBe(true);
  });

  it('still splits at English commas and full-width punctuation', () => {
    for (const text of ['yep, thats wild, totally broken and then some more words here', '对对对，笑死，这也太离谱了吧哈哈哈']) {
      let sawSplit = false;
      for (let i = 0; i < 60 && !sawSplit; i++) {
        if (segmentReply(text, { periodDropRate: 0 }).segments.length > 1) sawSplit = true;
      }
      expect(sawSplit).toBe(true);
    }
  });

  it('punctuation-free text keeps splitting at spaces and newlines', () => {
    const { segments } = segmentReply('对对对 笑死\n这也太离谱了', { periodDropRate: 0 });
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.every((s) => s.trim().length > 0)).toBe(true);
  });

  it('long half-width text stays within the length policy and loses no tail', () => {
    const text = 'this is a long english reply. '.repeat(30);
    const { segments } = segmentReply(text, { maxLength: 100, maxSentenceNum: 3, periodDropRate: 0 });
    expect(segments.length).toBeGreaterThan(1);
    expect(segments).not.toEqual(['嗯']);
    for (const s of segments) {
      expect([...s].length).toBeLessThanOrEqual(100);
    }
    expect(segments.join('')).toContain('long english reply');
  });

  it('paragraph breaks and long-tail characters survive the split', () => {
    const text = '第一段完了\n\n第二段也完了。';
    const { segments } = segmentReply(text, { periodDropRate: 0 });
    expect(segments.length).toBeGreaterThan(1);
    const tail = '这是个 Rare𠮷 测试。带点𠮷家表情🙂🚀✅。再看尾巴𠮷';
    const out = segmentReply(tail, { periodDropRate: 0 }).segments.join('');
    expect(out).toContain('𠮷');
    expect(out).toContain('🙂');
    expect(out).toContain('🚀');
  });

  it('fenced code is never split at . , or newline inside the fence', () => {
    const code = '看这段：```js\nconsole.log("a\\nb");```';
    for (let i = 0; i < 40; i++) {
      const { segments } = segmentReply(code, { periodDropRate: 0 });
      expect(segments.join('')).toContain('console.log("a\\nb")');
    }
  });

  it('QQ policy splits half-width text instead of rejecting it', () => {
    const text = 'x'.repeat(58) + '. ' + 'y'.repeat(58) + '. ' + 'z'.repeat(10);
    const bubbles = planQQTextBubbles(text);
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]!.endsWith('.')).toBe(true);
    expect([...bubbles[0]!].length).toBeLessThanOrEqual(120);
    expect([...bubbles[1]!].length).toBeLessThanOrEqual(120);
    expect(bubbles.join('')).toContain('z'.repeat(10));
  });

  it('QQ policy still protects URLs, code and emoji with the new split chars', () => {
    expect(planQQTextBubbles('看 https://example.com/?q=a!b;c.d,e')).toEqual(['看 https://example.com/?q=a!b;c.d,e']);
    expect(planQQTextBubbles('```js\nconst ok = true;\n```')).toEqual(['```js\nconst ok = true;\n```']);
    expect(planQQTextBubbles('🙂'.repeat(120))).toEqual(['🙂'.repeat(120)]);
  });

  it('QQ policy still rejects unbounded replies (no split char can save them)', () => {
    expect(() => planQQTextBubbles('甲'.repeat(121))).toThrow('压缩完整回答');
    expect(() => planQQTextBubbles('🙂'.repeat(241))).toThrow('压缩完整回答');
  });
});
