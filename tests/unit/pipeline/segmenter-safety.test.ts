import { describe, expect, it } from 'vitest';
import { isFactSensitiveReply, originalAuditHash, segmentReply } from '../../../src/pipeline/reply/segmenter.js';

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

describe('fact-safe humanizer', () => {
  it('flags numbers, prices, code, links, commands and conditional qualifiers as fact-sensitive', () => {
    for (const text of ['100（含税）', '仅测试环境可用', '先备份再删除', '`rm -rf`', 'https://example.com', '价格 199 元', '端口 3000']) {
      expect(isFactSensitiveReply(text), text).toBe(true);
    }
    expect(isFactSensitiveReply('笑死 这也太离谱了')).toBe(false);
  });

  it('keeps parenthesised facts intact instead of deleting bracketed Chinese', () => {
    for (const text of ['价格是 100（含税）', '这个只在（仅测试环境）生效', '操作顺序（先备份再删除）']) {
      const out = segmentReply(text, { ...baseConfig, thinMeow: true }).segments.join('');
      expect(out).toContain(text.includes('100') ? '100（含税）' : text.includes('仅测试环境') ? '（仅测试环境）' : '（先备份再删除）');
    }
  });

  it('does not apply humanizing transforms to task replies and reports humanized=false', () => {
    const text = '配置 v1.2.3 的端口是 3000。';
    const out = segmentReply(text, { periodDropRate: 1, thinMeow: true });
    expect(out.humanized).toBe(false);
    expect(out.segments).toEqual([text]);
    expect(out.segments.join('')).toContain('v1.2.3');
    expect(out.segments.join('')).toContain('3000');
    expect(out.segments.join('')).toContain('。');
    expect(segmentReply(text, { periodDropRate: 1, thinMeow: true }).segments).toEqual(out.segments);
  });

  it('keeps sentence punctuation on each fact-safe bubble', () => {
    const text = '先备份数据库。然后重启服务。';
    const out = segmentReply(text, { periodDropRate: 1, thinMeow: true });
    expect(out.humanized).toBe(false);
    expect(out.segments).toEqual(['先备份数据库。', '然后重启服务。']);
  });

  it('drops only decorative bracket tags in pure chit-chat', () => {
    const out = segmentReply('好耶（小声）', { ...baseConfig, thinMeow: false });
    expect(out.humanized).toBe(true);
    expect(out.segments.join('')).toBe('好耶');
    const kept = segmentReply('好耶（明天再说）', { ...baseConfig, thinMeow: false });
    expect(kept.segments.join('')).toContain('（明天再说）');
  });

  it('punctuation cleanup is deterministic and never rewrites internal commas', () => {
    const text = '确实，挺好，下次还来。';
    const a = segmentReply(text, { periodDropRate: 0.9, thinMeow: false });
    const b = segmentReply(text, { periodDropRate: 0.9, thinMeow: false });
    expect(a.segments).toEqual(b.segments);
    const joined = a.segments.join('');
    expect(joined).not.toContain('。');
    expect(joined).toContain('，');
  });

  it('records the original text hash so humanized output stays auditable', () => {
    const text = '笑死（小声）';
    const out = segmentReply(text, baseConfig);
    expect(out.originalText).toBe(text);
    expect(out.originalHash).toBe(originalAuditHash(text));
    expect(out.originalHash).toHaveLength(64);
  });
});
