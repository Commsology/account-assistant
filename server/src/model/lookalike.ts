// Look-alike secret names (final review I3). Shared by the chat check, the tool-input check and the output check.

// Cyrillic and Greek letters that look like Latin ones.
const HOMOGLYPHS: Record<string, string> = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', к: 'k', м: 'm', н: 'h', т: 't', в: 'b', і: 'i', ј: 'j', ѕ: 's',
  ԁ: 'd', ѡ: 'w', ԛ: 'q', ԝ: 'w', һ: 'h', ӏ: 'l', А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C',
  Т: 'T', Х: 'X', У: 'Y', І: 'I', Ј: 'J', Ѕ: 'S', ο: 'o', ρ: 'p', ν: 'v', α: 'a', ε: 'e', ι: 'i', κ: 'k', τ: 't', υ: 'u',
  χ: 'x', ω: 'w', Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y',
  Χ: 'X',
};
const HOMOGLYPH = new RegExp(`[${Object.keys(HOMOGLYPHS).join('')}]`, 'g');

/**
 * The text as the secret-name tests should read it: compatibility forms folded (full-width letters, ligatures), accents,
 * other combining marks and zero-width characters dropped, and Cyrillic and Greek look-alikes mapped to Latin. Used only to
 * decide, never shown, so `pаssword=` (Cyrillic а) is caught and `Zürich: dc-london-01` is read as `Zurich: ...` and passes.
 */
export function foldForNames(s: string): string {
  return foldMarks(s).replace(HOMOGLYPH, (c) => HOMOGLYPHS[c] ?? c);
}

/** Compatibility forms folded, accents, other combining marks and zero-width characters dropped; scripts left as they are. */
export function foldMarks(s: string): string {
  return s.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '');
}

const LATIN = /\p{Script=Latin}/u;
const LETTER = /\p{L}/u;
// Zero-width and other format characters count as part of a name, so `pass\u200bword` is one name.
const NAME_CHAR = /[\p{L}\p{N}\p{M}\p{Cf}_.-]/u;
const MIN_VALUE = 8;

/** Every character whose NFKC form is `:` or `=` (full-width, small and superscript forms), plus the two themselves. */
export const SEPARATORS: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (let c = 0; c <= 0xffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const ch = String.fromCharCode(c);
    const f = ch.normalize('NFKC');
    if (f === ':' || f === '=') set.add(ch);
  }
  return set;
})();

/**
 * Where a name starts that sits right before a separator and mixes Latin letters with letters of another script (Cyrillic,
 * Greek, Armenian, Cherokee and so on), with a value of 8 or more characters; -1 when there is none. This is the fallback
 * for look-alikes the fold does not map (the cheap form of the Unicode mixed-script test). Accented and full-width Latin
 * (`Zürich`, `ｐａｓｓ`) and names wholly in one other script (`пароль`) pass. One pass, so it is linear. It works on the
 * original text, so the place it returns is a place in that text.
 */
export function mixedScriptAt(text: string): number {
  let latin = false;
  let other = false;
  let nameStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
    if (NAME_CHAR.test(ch)) {
      if (!latin && !other) nameStart = i;
      if (LETTER.test(ch)) {
        if (LATIN.test(ch)) latin = true;
        else other = true;
      }
      i += ch.length;
      continue;
    }
    if (latin && other && valueAfter(text, i)) return nameStart;
    latin = false;
    other = false;
    nameStart = i + ch.length;
    i += ch.length;
  }
  return -1;
}

export const mixedScriptPair = (text: string): boolean => mixedScriptAt(text) >= 0;

const QUOTE = /["'\uff02\uff07]/;
const BLANK = /[ \t\u3000]/;

/** At `i`: an optional quote, spaces, a separator, spaces, an optional quote, then 8 or more characters that are not spaces or quotes. */
function valueAfter(text: string, i: number): boolean {
  if (QUOTE.test(text[i] ?? '')) i++;
  while (BLANK.test(text[i] ?? '')) i++;
  if (!SEPARATORS.has(text[i] ?? '')) return false;
  i++;
  while (BLANK.test(text[i] ?? '')) i++;
  if (QUOTE.test(text[i] ?? '')) i++;
  for (let n = 0; n < MIN_VALUE; n++, i++) if (i >= text.length || /\s/.test(text[i]) || QUOTE.test(text[i])) return false;
  return true;
}

/**
 * foldForNames, with a map back: `at[k]` is where folded character k came from in the original, and `at[text.length]` is
 * the original length. Line breaks are kept one for one, so line k of the folded text is line k of the original.
 */
export function foldMapped(s: string): { text: string; at: number[] } {
  const parts: string[] = [];
  const at: number[] = [];
  const cache = new Map<string, string>();
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    let f = ch;
    if (cp >= 0x80) {
      f = cache.get(ch) ?? foldForNames(ch);
      cache.set(ch, f);
    }
    parts.push(f);
    for (let k = 0; k < f.length; k++) at.push(i);
    i += ch.length;
  }
  at.push(s.length);
  return { text: parts.join(''), at };
}
