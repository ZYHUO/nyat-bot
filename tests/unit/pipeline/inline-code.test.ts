import { describe, expect, it } from 'vitest';
import { findInlineCodeSpans } from '../../../src/pipeline/reply/inline-code.js';

describe('inline code spans', () => {
  it('matches equal-length delimiters around shorter runs', () => {
    const text = '前缀 ``a `.` b`` 后缀';
    expect(findInlineCodeSpans(text)).toEqual([[3, text.indexOf(' 后缀')]]);
  });

  it('does not close on a longer backtick run', () => {
    const text = '前缀 `a ``` b, c` 后缀';
    expect(findInlineCodeSpans(text)).toEqual([[3, text.indexOf(' 后缀')]]);
  });

  it('ignores unmatched openers', () => {
    expect(findInlineCodeSpans('plain ` text')).toEqual([]);
  });
});
