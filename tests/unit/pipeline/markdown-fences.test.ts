import { describe, expect, it } from 'vitest';
import { findMarkdownFenceSpans } from '../../../src/pipeline/reply/markdown-fences.js';

describe('markdown fence spans', () => {
  it('closes a top-level fence before following prose', () => {
    const text = '```js\nconst x = 1;\n```\nafter';
    expect(findMarkdownFenceSpans(text)).toEqual([[0, text.indexOf('\nafter')]]);
  });

  it('retains an outer list container when a blockquote continuation closes the fence', () => {
    const text = '- > ```js\n  > const x = 1;\n  > ```\nafter';
    expect(findMarkdownFenceSpans(text)).toEqual([[0, text.indexOf('\nafter')]]);
  });

  it('tracks blockquote and list containers without treating literal list markers as closers', () => {
    const quoted = '> ```js\n> - ```\n> const x = 1;\n> ```\nafter';
    expect(findMarkdownFenceSpans(quoted)).toEqual([[0, quoted.indexOf('\nafter')]]);
    const listed = '- ```js\n  const x = 1;\n  ```\nafter';
    expect(findMarkdownFenceSpans(listed)).toEqual([[0, listed.indexOf('\nafter')]]);
  });
});
