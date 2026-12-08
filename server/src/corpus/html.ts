/** Decode the HTML entities that appear in titles, descriptions and page text. Whitespace is left alone. */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const DROPPED = 'script|style|noscript|svg|template|nav|header|footer|head|iframe';
const HEADING = 'h[1-6]';
const BLOCK = 'p|div|section|article|main|aside|ul|ol|table|thead|tbody|tr|pre|blockquote|figure|figcaption|dl|dt|dd|form|fieldset|details|summary|hr';

/**
 * Reduce an HTML page to its main text. Script, style, navigation, header and footer blocks are
 * dropped. Headings and other blocks become their own lines. No parser: a regex pass is enough
 * for reading, and the result is only ever given to the model as data.
 */
export function htmlToText(html: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const tag of DROPPED.split('|')) s = s.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}\\s*>`, 'gi'), '');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(s);
  if (main) s = main[1];
  s = s
    .replace(new RegExp(`</?(${HEADING})\\b[^>]*>`, 'gi'), '\n\n')
    .replace(new RegExp(`</?(${BLOCK})\\b[^>]*>`, 'gi'), '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(li|td|th)\s*>/gi, (_, t: string) => (t.toLowerCase() === 'li' ? '\n' : ' '))
    .replace(/<[^>]+>/g, '');
  return decodeEntities(s)
    .split('\n')
    .map((l) => l.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
