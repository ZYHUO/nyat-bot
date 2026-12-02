export type InlineCodeSpan = readonly [start: number, end: number];

/**
 * Locate CommonMark code spans. An opener closes only on a backtick run of
 * exactly the same length; shorter or longer runs inside the span are literal
 * content. Unmatched openers are ordinary text.
 */
export function findInlineCodeSpans(text: string): InlineCodeSpan[] {
  const spans: InlineCodeSpan[] = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] !== '`') {
      index++;
      continue;
    }
    const start = index;
    while (text[index] === '`') index++;
    const length = index - start;
    let search = index;
    let end = -1;
    while (search < text.length) {
      if (text[search] !== '`') {
        search++;
        continue;
      }
      const runStart = search;
      while (text[search] === '`') search++;
      if (search - runStart === length) {
        end = search;
        break;
      }
    }
    if (end >= 0) {
      spans.push([start, end]);
      index = end;
    }
  }
  return spans;
}
