export type MarkdownFenceSpan = readonly [start: number, end: number];

interface FenceContainer {
  signature: string[];
  listIndent: number;
}

interface ParsedFenceLine {
  content: string;
  indent: number;
  leadingIndent: number;
  container: FenceContainer;
}

/**
 * Locate CommonMark fenced code blocks line by line. Closing fences must use
 * the same marker, be at least as long as the opener, and contain only spaces
 * or tabs after the run. Inline marker runs therefore never close a block.
 * Blockquote and list-item container prefixes are ignored for fence matching,
 * while the returned span still covers the original container text.
 */
export function findMarkdownFenceSpans(text: string): MarkdownFenceSpan[] {
  const spans: MarkdownFenceSpan[] = [];
  let offset = 0;
  let open: { marker: '`' | '~'; length: number; start: number; container: FenceContainer } | null = null;

  while (offset < text.length) {
    let lineEnd = text.indexOf('\n', offset);
    if (lineEnd < 0) lineEnd = text.length;
    const contentEnd = lineEnd > offset && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    const parsed = parseContainerLine(text.slice(offset, contentEnd));

    if (!open) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(parsed.content);
      if (match) {
        const run = match[1]!;
        const marker = run[0] as '`' | '~';
        const info = match[2]!;
        if (marker !== '`' || !info.includes('`')) {
          open = { marker, length: run.length, start: offset, container: parsed.container };
        }
      }
    } else {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(parsed.content);
      if (close && close[1]![0] === open.marker && close[1]!.length >= open.length
        && sameContainer(open.container, parsed)) {
        spans.push([open.start, lineEnd]);
        open = null;
      }
    }

    offset = lineEnd + 1;
  }

  if (open) spans.push([open.start, text.length]);
  return spans;
}

function parseContainerLine(line: string): ParsedFenceLine {
  let rest = line;
  const leadingIndent = /^ */.exec(rest)?.[0].length ?? 0;
  const signature: string[] = [];
  let listIndent = 0;
  for (;;) {
    const quote = /^ {0,3}>[ \t]?/.exec(rest);
    if (quote) {
      signature.push('quote');
      rest = rest.slice(quote[0].length);
      continue;
    }
    const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(rest);
    if (item) {
      signature.push('list');
      listIndent = Math.max(listIndent, item[0].length);
      rest = rest.slice(item[0].length);
      continue;
    }
    break;
  }
  const contentIndent = /^ */.exec(rest)?.[0].length ?? 0;
  return { content: rest, indent: leadingIndent + contentIndent, leadingIndent, container: { signature, listIndent } };
}

function sameContainer(open: FenceContainer, candidate: ParsedFenceLine): boolean {
  const current = candidate.container;
  const signature = open.signature[0] === 'list' && current.signature[0] === 'quote'
    && candidate.leadingIndent >= open.listIndent
    ? ['list', ...current.signature]
    : current.signature;
  if (signature.length > open.signature.length) return false;
  for (let index = 0; index < signature.length; index++) {
    if (signature[index] !== open.signature[index]) return false;
  }
  const missing = open.signature.slice(signature.length);
  if (missing.some(prefix => prefix !== 'list')) return false;
  if (missing.length > 0 && candidate.indent < open.listIndent) return false;
  return true;
}
