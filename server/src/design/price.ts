// Finding a unit price in the output of a command (plan 8, Task 22). A price is accepted only from a field the command
// itself names as a price: a JSON key (or a label on a line of text) whose last word is price, cost, amount, rate or
// charge, and that equals the field the assistant named. A number from any other field is not a price.
// The output is hostile text: every search below is linear, or bounded, in the length of the output.

const PRICE_WORDS = new Set(['price', 'prices', 'cost', 'amount', 'rate', 'charge']);

/**
 * True when the LAST word of a key or label is a price word (a trailing usd is ignored): unitPrice, hourly_cost,
 * price_usd and amount are prices; cost_center, rate_limit, charge_code and rateable_quantity are not.
 */
export function isPriceKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
  // "price per hour", "cost_per_month": the unit is not part of the name.
  if (words.length >= 3 && words[words.length - 2] === 'per') words.splice(-2);
  if (words[words.length - 1] === 'usd') words.pop();
  return words.length > 0 && PRICE_WORDS.has(words[words.length - 1]!);
}

const same = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

/** A number or a numeric string such as "20.25" or "1,234.50" (commas only as thousands separators); otherwise undefined. */
function numeric(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!/^\d{1,3}(,\d{3})+(\.\d+)?$|^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return undefined;
  const n = Number(t.replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

function inJson(v: unknown, field: string, want: number): boolean {
  if (Array.isArray(v)) return v.some((x) => inJson(x, field, want));
  if (v === null || typeof v !== 'object') return false;
  return Object.entries(v).some(([k, x]) => {
    if (k.toLowerCase() === field && isPriceKey(k)) {
      const n = numeric(x);
      if (n !== undefined && same(n, want)) return true;
    }
    return inJson(x, field, want);
  });
}

// For output cut off in the middle: every "key": value pair that is still whole.
const PAIR = /"([^"\\]{1,100})"\s*:\s*("?)(-?[\d.,eE+]{1,40})\2\s*(?=[,}\]\s]|$)/g;

/** The most text searched, and the most places a JSON document may start. */
const MAX_TEXT = 262_144;
const MAX_STARTS = 6;
const START = /^[ \t]*[[{]/gm;

/**
 * The strict check, from the first line that starts with [ or { (so a banner before the JSON does not hide it): one
 * document, then JSON lines, then the whole pairs of output that was cut off. undefined when no JSON is there at all.
 * Only the first few start lines are tried as documents, each cut from the text by offset, so many start lines cost
 * little.
 */
function jsonLike(whole: string, field: string, want: number): boolean | undefined {
  const text = whole.slice(0, MAX_TEXT);
  const starts: number[] = [];
  for (const m of text.matchAll(START)) {
    starts.push(m.index!);
    if (starts.length >= MAX_STARTS) break;
  }
  if (starts.length === 0) return undefined;
  for (const at of starts) {
    try {
      return inJson(JSON.parse(text.slice(at)), field, want);
    } catch {
      // not one document from here
    }
  }
  const tail = text.slice(starts[0]!);
  let seen = false;
  let found = false;
  let from = 0;
  while (from < tail.length) {
    let end = tail.indexOf('\n', from);
    if (end < 0) end = tail.length;
    const line = tail.slice(from, end);
    from = end + 1;
    if (!/^[ \t]*[[{]/.test(line)) continue;
    try {
      const v = JSON.parse(line) as unknown;
      seen = true;
      if (inJson(v, field, want)) found = true;
    } catch {
      // not a whole line
    }
  }
  for (const m of tail.matchAll(PAIR)) {
    seen = true;
    if (m[1]!.toLowerCase() === field && isPriceKey(m[1]!)) {
      const n = numeric(m[3]);
      if (n !== undefined && same(n, want)) found = true;
    }
  }
  return seen ? found : undefined;
}

const NUM = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?';
const escapeRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '[ _-]');

/** True when `text` holds the price `want` in a field called `field` (case does not matter). */
export function priceFound(text: string, field: string, want: number): boolean {
  const f = field.trim().toLowerCase();
  if (!isPriceKey(field.trim())) return false;
  const j = jsonLike(text, f, want);
  if (j !== undefined) return j;
  // Text: the number must come directly after the label (a colon or equals sign, spaces and a currency sign may sit between).
  // Bounded, non-overlapping gaps; the number must be on the label's own line (a gap holds no line break).
  const gap = '[ \\t]{0,10}';
  const unit = '(?:[ \\t]{0,10}\\([A-Za-z ]{1,10}\\)|[ \\t]{1,10}per[ \\t]{1,10}[A-Za-z]{1,10})?';
  const re = new RegExp(`(?<![\\w])${escapeRe(f)}(?![\\w])${unit}${gap}(?:[:=]${gap})?(?:[$€£]${gap})?(${NUM})(?![\\w.])`, 'gi');
  for (const m of text.slice(0, MAX_TEXT).matchAll(re)) if (same(Number(m[1]!.replace(/,/g, '')), want)) return true;
  return false;
}
