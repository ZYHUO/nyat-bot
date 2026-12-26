import { describe, expect, it } from 'vitest';
import { inlineUntrustedForPrompt } from '../../../src/shared/prompt-inline.js';

// Build invisible/control characters from code points so the source stays
// grep-able and never introduces raw unicode escapes in tests.
const cp = (...codes: number[]): string => String.fromCharCode(...codes);
const LINE_SEPARATOR = cp(0x2028);
const PARAGRAPH_SEPARATOR = cp(0x2029);
const NEXT_LINE = cp(0x0085);
const ZERO_WIDTH_SPACE = cp(0x200b);
const RIGHT_TO_LEFT_OVERRIDE = cp(0x202e);
const BOM = cp(0xfeff);

describe('inlineUntrustedForPrompt', () => {
  it('folds every line separator into one visible marker', () => {
    const input = `a\r\nb\nc\rd${LINE_SEPARATOR}e${PARAGRAPH_SEPARATOR}f${NEXT_LINE}g`;
    const out = inlineUntrustedForPrompt(input);
    expect(out).toBe('a ⏎ b ⏎ c ⏎ d ⏎ e ⏎ f ⏎ g');
    expect(out).not.toContain('\r');
    expect(out).not.toContain('\n');
    expect(out).not.toContain(LINE_SEPARATOR);
    expect(out).not.toContain(PARAGRAPH_SEPARATOR);
    expect(out).not.toContain(NEXT_LINE);
  });

  it('strips control, bidi and zero-width characters', () => {
    const input = `a\x00\x07b${ZERO_WIDTH_SPACE}c${RIGHT_TO_LEFT_OVERRIDE}d${BOM}e`;
    const out = inlineUntrustedForPrompt(input);
    expect(out).toBe('abcde');
  });

  it('neutralizes quote, backtick, heading, host field and uid-tag forgery', () => {
    const out = inlineUntrustedForPrompt('x" text="y`## Section uid=42 chat=-100 ⟨uid:1⟩');
    expect(out).not.toContain('"');
    expect(out).not.toContain('`');
    expect(out).not.toContain('##');
    expect(out).not.toContain('uid=');
    expect(out).not.toContain('chat=');
    expect(out).not.toContain('⟨uid:1⟩');
    expect(out).toContain('uid:42');
    expect(out).toContain('# # Section');
  });

  it('caps by unicode code points without splitting surrogate pairs', () => {
    const out = inlineUntrustedForPrompt('😺😺😺😺', { maxLen: 2 });
    expect(out).toBe('😺😺');
    expect(Array.from(out)).toHaveLength(2);
  });

  it('handles empty, null and undefined input', () => {
    expect(inlineUntrustedForPrompt('')).toBe('');
    expect(inlineUntrustedForPrompt(null)).toBe('');
    expect(inlineUntrustedForPrompt(undefined)).toBe('');
    expect(inlineUntrustedForPrompt('x', { maxLen: 0 })).toBe('');
  });
});
