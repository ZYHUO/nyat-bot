import { describe, expect, it } from 'vitest';
import { segmentReply } from '../../../src/pipeline/reply/segmenter.js';

const baseConfig = { periodDropRate: 0, thinMeow: false, enableKaomojiProtection: false };

describe('segmenter content safety', () => {
  it('splits ordinary English periods while protecting versions, decimals and domains', () => {
    expect(segmentReply('aa.bb.cc.dd.ee', { periodDropRate: 0 }).segments.length).toBeGreaterThan(1);
    for (const text of ['v1.2.3', '1.25', 'example.com']) {
      expect(segmentReply(text, { periodDropRate: 0 }).segments.join('')).toContain(text);
    }
  });

  it('preserves semantic versions with prerelease and build identifiers', () => {
    for (const version of ['1.2.3-beta.4', '1.2.3+build.4', 'v1.2.3-rc.1+build.2']) {
      expect(segmentReply(`版本 ${version} 很重要`, baseConfig).segments.join('')).toContain(version);
    }
  });

  it('does not split thousands-separated numbers at commas', () => {
    const segments = segmentReply('数值 1,000,000 很重要', { ...baseConfig, maxLength: 5 }).segments;
    expect(segments.join('')).toContain('1,000,000');
  });

  it('does not split URLs at dots', () => {
    const text = '打开 https://example.com/path。然后继续。';
    const { segments } = segmentReply(text, baseConfig);
    expect(segments.join('')).toContain('https://example.com/path');
  });

  it('does not split version strings or decimals at dots', () => {
    const text = '版本 v1.2.3 和数值 3.14 都要保留。';
    const { segments } = segmentReply(text, baseConfig);
    expect(segments.join('')).toContain('v1.2.3');
    expect(segments.join('')).toContain('3.14');
  });

  it('preserves a short fenced code block exactly', () => {
    const fence = '```js\nconst x = 1;\nconsole.log(x);\n```';
    const { segments } = segmentReply(`看这个\n${fence}\n完成。`, baseConfig);
    expect(segments.join('\n')).toContain(fence);
  });

  it('preserves leading dots and ellipses', () => {
    expect(segmentReply('.env 很重要', baseConfig).segments.join('')).toContain('.env');
    expect(segmentReply('等等...对吧', baseConfig).segments.join('')).toContain('等等...对吧');
  });

  it('does not collide with literal atomic placeholder text', () => {
    const text = '__ATOMIC_0__ https://example.com';
    const { segments } = segmentReply(text, baseConfig);
    expect(segments.join('')).toContain('__ATOMIC_0__');
    expect(segments.join('')).toContain('https://example.com');
    expect(segments.join('')).not.toContain('https://example.comhttps://example.com');
  });

  it('preserves multi-backtick inline code spans across newlines', () => {
    const text = '看这段：```js\nconsole.log("a\\nb");```';
    expect(segmentReply(text, baseConfig).segments).toEqual([text]);
  });

  it('protects inline code when a longer backtick run appears inside', () => {
    const code = '`a ``` b, c`';
    const segments = segmentReply(`前缀 ${code} 后缀`, { ...baseConfig, maxLength: 5 }).segments;
    expect(segments.some(segment => segment.includes(code))).toBe(true);
  });

  it('preserves dots inside inline code spans', () => {
    for (const text of ['请用 `arr[0].x` 取值', '请用 `./config` 文件']) {
      const segments = segmentReply(text, baseConfig).segments;
      expect(segments.some(segment => segment.includes(text.slice(text.indexOf('`'), text.lastIndexOf('`') + 1)))).toBe(true);
    }
  });

  it('preserves fences nested in blockquotes and list items', () => {
    const quoted = '> ```js\n> const s = "```";\n> const x = 1;\n> ```';
    const listed = '- ```js\n  const s = "```";\n  const x = 1;\n  ```';
    const quotedLiteralListFence = '> ```js\n> - ```\n> const x = 1;\n> ```';
    expect(segmentReply(quoted, baseConfig).segments).toEqual([quoted]);
    expect(segmentReply(listed, baseConfig).segments).toEqual([listed]);
    expect(segmentReply(quotedLiteralListFence, baseConfig).segments).toEqual([quotedLiteralListFence]);
  });

  it('does not close a fence on an inline matching run', () => {
    const fence = '```js\nconst s = "```";\nconst x = 1;\n```';
    expect(segmentReply(fence, baseConfig).segments).toEqual([fence]);
  });

  it('accepts a closing fence longer than its opener', () => {
    const fence = '```js\nconst x = 1;\n````';
    expect(segmentReply(fence, baseConfig).segments).toEqual([fence]);
  });

  it('preserves a longer outer fence containing shorter inner fences', () => {
    const fence = '````markdown\n```js\nconst x = 1;\n```\n````';
    expect(segmentReply(fence, baseConfig).segments).toEqual([fence]);
  });

  it('preserves nested backtick Markdown inside a tilde fence', () => {
    const fence = '~~~markdown\n```js\nconst x = 1;\n```\n~~~';
    expect(segmentReply(fence, baseConfig).segments).toEqual([fence]);
  });

  it('keeps an atomic URL intact across a forced length boundary', () => {
    const url = 'https://example.com/';
    const { segments } = segmentReply(`${'字'.repeat(210)}${url}`, baseConfig);
    expect(segments.join('')).toContain(url);
    expect(segments.join('')).not.toContain('__NYAT_');
  });

  it('restores atomic fenced content literally without replacement-token expansion', () => {
    const fence = '```js\nconst a = "$& $$ $`";\n```';
    const { segments } = segmentReply(fence, baseConfig);
    expect(segments.join('\n')).toContain(fence);
  });

  it('preserves standard tilde-fenced Markdown as one atomic bubble', () => {
    const fence = '~~~js\nconst x = 1;\n~~~';
    expect(segmentReply(fence, baseConfig).segments).toEqual([fence]);
  });

  it('keeps an over-length fenced code block in one bubble', () => {
    const fence = `\`\`\`js\n${Array.from({ length: 30 }, (_, index) => `const value${index} = ${index};`).join('\n')}\n\`\`\``;
    const { segments } = segmentReply(`看这个\n${fence}\n完成。`, { ...baseConfig, maxLength: 80, maxSentenceNum: 10 });
    expect(segments.filter(segment => segment.includes('```'))).toHaveLength(1);
    expect(segments.join('\n')).toContain(fence);
  });
});
