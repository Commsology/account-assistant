import { describe, expect, it } from 'vitest';
import { parseLine, quoteForRemote, type Redirect, type Stage } from '../command/parse.js';

const S = (...argv: string[]): Stage => ({ argv, redirects: [] });
const R = (argv: string[], ...redirects: Redirect[]): Stage => ({ argv, redirects });

// Every refusal reason fragment. A reason must contain its own fragment and no other one.
const FRAGMENTS = [
  'too long', 'one line', 'one command line', 'variables', 'substitution', 'input redirection', 'subshell',
  'comment', 'unclosed quote', 'empty command', 'control character', 'invisible', 'output redirection',
  'file name', 'backslash', 'only once',
] as const;
type Fragment = (typeof FRAGMENTS)[number];
type Expected = Stage[] | `refused:${Fragment}`;

const CASES: [string, Expected][] = [
  // Words and quotes (brief)
  ['a b  c', [S('a', 'b', 'c')]],
  [`a 'b c' "d e"`, [S('a', 'b c', 'd e')]],
  [`a "it's"`, [S('a', "it's")]],
  [`a 'say "hi"'`, [S('a', 'say "hi"')]],
  ['a b\\ c', [S('a', 'b c')]],
  ['a "x\\"y"', [S('a', 'x"y')]],
  [`a ''`, [S('a', '')]],
  // Pipes (brief)
  ['a | b | c', [S('a'), S('b'), S('c')]],
  ['a|b', [S('a'), S('b')]],
  [`jq '.[] | .name' f`, [S('jq', '.[] | .name', 'f')]],
  [`awk '{print $1}'`, [S('awk', '{print $1}')]],
  // Redirects (brief)
  ['a > out.json', [R(['a'], { fd: 1, op: '>', target: 'out.json' })]],
  ['a >> log.txt', [R(['a'], { fd: 1, op: '>>', target: 'log.txt' })]],
  ['a 2>/dev/null', [R(['a'], { fd: 2, op: '>', target: '/dev/null' })]],
  ['a 2>&1 | b', [R(['a'], { fd: 2, op: 'merge' }), S('b')]],
  // No expansion (brief)
  ['a ~/x', [S('a', '~/x')]],
  ['a FOO=1', [S('a', 'FOO=1')]],
  // Refusals (brief)
  ['a "$HOME"', 'refused:variables'],
  ['a $X', 'refused:variables'],
  ['a $(b)', 'refused:substitution'],
  ['a `b`', 'refused:substitution'],
  ['a "x`y`"', 'refused:substitution'],
  ['a ; b', 'refused:one command line'],
  ['a && b', 'refused:one command line'],
  ['a || b', 'refused:one command line'],
  ['a &', 'refused:one command line'],
  ['a < in', 'refused:input redirection'],
  ['a <(b)', 'refused:input redirection'],
  ['cat <<EOF', 'refused:input redirection'],
  ['FOO=1 a', 'refused:variables'],
  ['(a)', 'refused:subshell'],
  ['{ a; }', 'refused:one command line'],
  ['a #x', 'refused:comment'],
  [`a 'open`, 'refused:unclosed quote'],
  ['a "open', 'refused:unclosed quote'],
  ['a\nb', 'refused:one line'],
  ['a |', 'refused:empty command'],
  ['| a', 'refused:empty command'],
  ['a || ', 'refused:one command line'], // pre-flight ruling T6
  ['a'.repeat(8001), 'refused:too long'],

  // Beyond the brief: escapes
  ['a\\;b', [S('a;b')]],
  ['a\\$x', [S('a$x')]],
  ['a\\|b', [S('a|b')]],
  ['a "\\$HOME"', [S('a', '$HOME')]],
  ['a "\\`x\\`"', [S('a', '`x`')]],
  ['a "a\\tb"', [S('a', 'a\\tb')]],
  ['a "a\\\\b"', [S('a', 'a\\b')]],
  [`a 'a\\b'`, [S('a', 'a\\b')]],
  [`a 'x$y'`, [S('a', 'x$y')]],
  [`a '$(b)' '\`b\`' ';&&||<>(){}#'`, [S('a', '$(b)', '`b`', ';&&||<>(){}#')]],
  ['a\\', 'refused:backslash'],
  // Beyond the brief: words
  ['a ""', [S('a', '')]],
  [`a''b`, [S('ab')]],
  [`a'b'"c"d`, [S('abcd')]],
  [`a "#x" b#c`, [S('a', '#x', 'b#c')]],
  ['a\tb', [S('a', 'b')]],
  ['  a  ', [S('a')]],
  ['a {} x{1,2} [*] *.json', [S('a', '{}', 'x{1,2}', '[*]', '*.json')]],
  ['"FOO=1" a', [S('FOO=1', 'a')]],
  ['FOO+=1 a', 'refused:variables'],
  ['FOO[0]=1 a', 'refused:variables'],
  ['FOO=1', 'refused:variables'],
  ['a | FOO=1 b', 'refused:variables'],
  ['=x a', [S('=x', 'a')]],
  ['1FOO=x a', [S('1FOO=x', 'a')]],
  // Beyond the brief: file descriptors
  ['a 2 > x', [R(['a', '2'], { fd: 1, op: '>', target: 'x' })]],
  ['a2>x', [R(['a2'], { fd: 1, op: '>', target: 'x' })]],
  ['a "2">x', [R(['a', '2'], { fd: 1, op: '>', target: 'x' })]],
  ['a 1>x', [R(['a'], { fd: 1, op: '>', target: 'x' })]],
  ['a 2>>err.txt', [R(['a'], { fd: 2, op: '>>', target: 'err.txt' })]],
  ['a>out', [R(['a'], { fd: 1, op: '>', target: 'out' })]],
  ['a >out|b', [R(['a'], { fd: 1, op: '>', target: 'out' }), S('b')]],
  [`a > 'my file.json'`, [R(['a'], { fd: 1, op: '>', target: 'my file.json' })]],
  ['a 2>"&1"', [R(['a'], { fd: 2, op: '>', target: '&1' })]],
  ['a > f 2>&1', [R(['a'], { fd: 1, op: '>', target: 'f' }, { fd: 2, op: 'merge' })]],
  ['a 2>/dev/null x', [R(['a', 'x'], { fd: 2, op: '>', target: '/dev/null' })]],
  ['> f a', [R(['a'], { fd: 1, op: '>', target: 'f' })]],
  ['a 2>&1x', 'refused:output redirection'],
  ['a 2>&2', 'refused:output redirection'],
  ['a >&2', 'refused:output redirection'],
  ['a 1>&2', 'refused:output redirection'],
  ['a &>f', 'refused:output redirection'],
  ['a |& b', 'refused:output redirection'],
  ['a >| f', 'refused:output redirection'],
  ['a 3>x', 'refused:output redirection'],
  ['a 2>&-', 'refused:output redirection'],
  ['a >>> f', 'refused:file name'],
  ['a >(b)', 'refused:subshell'],
  ['a >', 'refused:file name'],
  ['a > | b', 'refused:file name'],
  [`a > ''`, 'refused:file name'],
  ['a > x > y', 'refused:only once'],
  ['a 2>&1 2>/dev/null', 'refused:only once'],
  ['> f', 'refused:empty command'],
  [`'' a`, 'refused:empty command'],
  ['a | "" b', 'refused:empty command'],
  // Beyond the brief: dollar forms
  ['a $', 'refused:variables'],
  [`a $'x'`, 'refused:variables'],
  ['a ${X}', 'refused:variables'],
  ['a "${X}"', 'refused:variables'],
  ['a $((1+1))', 'refused:substitution'],
  ['a "$(b)"', 'refused:substitution'],
  ['a <<< x', 'refused:input redirection'],
  ['a <> f', 'refused:input redirection'],
  // Beyond the brief: chaining and empty commands
  ['a | | b', 'refused:empty command'],
  ['a ||', 'refused:one command line'],
  ['a;b', 'refused:one command line'],
  ['a&&b', 'refused:one command line'],
  ['a & b', 'refused:one command line'],
  ['', 'refused:empty command'],
  ['   ', 'refused:empty command'],
  ['a (b)', 'refused:subshell'],
  ['a)', 'refused:subshell'],
  ['#a', 'refused:comment'],
  ['a > #x', 'refused:comment'],
  // Beyond the brief: line breaks, control and invisible characters
  [`a 'x\ny'`, [S('a', 'x\ny')]],
  ['a "x\ny"', 'refused:one line'],
  ['a \\\nb', 'refused:one line'],
  ['a\rb', 'refused:one line'],
  ['a\u2028b', 'refused:one line'],
  ['a\u2029b', 'refused:one line'],
  ['a\u0085b', 'refused:one line'],
  ['a\0b', 'refused:control character'],
  [`a 'x\0y'`, 'refused:control character'],
  ['a \u001b[31mred', 'refused:control character'],
  [`a '\u001b[2K'`, 'refused:control character'],
  ['a\u007fb', 'refused:control character'],
  ['a\u009bb', 'refused:control character'],
  ['a\u000bb', 'refused:control character'],
  ['a \u202eb', 'refused:invisible'],
  [`a '\u2066x\u2069'`, 'refused:invisible'],
  ['a\u200bb', 'refused:invisible'],
  ['a \ufeffb', 'refused:invisible'],
  ['a \ud800', 'refused:invisible'],
  // Beyond the brief: look-alike characters are ordinary text, never operators
  ['a \uff5c b', [S('a', '\uff5c', 'b')]],
  ['a \uff1e out', [S('a', '\uff1e', 'out')]],
  ['a \u2502 b \u2758 c', [S('a', '\u2502', 'b', '\u2758', 'c')]],
  ['a\u00a0b', [S('a\u00a0b')]],
  ['a \uff1b b \uff06\uff06 c', [S('a', '\uff1b', 'b', '\uff06\uff06', 'c')]],
  ['oc get pods \u{1f600}', [S('oc', 'get', 'pods', '\u{1f600}')]],
  // Beyond the brief: length
  ['a'.repeat(8000), [S('a'.repeat(8000))]],
  ['a '.repeat(4000), [S(...Array<string>(4000).fill('a'))]],
  ['|'.repeat(8000), 'refused:empty command'],
  [`'`.repeat(7999), 'refused:unclosed quote'],
];

describe('parseLine', () => {
  it.each(CASES)('%j', (line, expected) => {
    const parsed = parseLine(line);
    if (typeof expected === 'string') {
      const fragment = expected.slice('refused:'.length);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.reason.toLowerCase()).toContain(fragment);
      for (const other of FRAGMENTS) {
        if (other !== fragment) expect(parsed.reason.toLowerCase()).not.toContain(other);
      }
    } else {
      expect(parsed).toEqual({ ok: true, stages: expected });
    }
  });

  it('gives a refusal reason that does not echo the line', () => {
    const parsed = parseLine('a $SECRET_VALUE_xyz');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).not.toContain('SECRET_VALUE_xyz');
  });
});

describe('quoteForRemote', () => {
  it(`single-quotes each word, writing ' as '"'"'`, () => {
    expect(quoteForRemote(['cat', "it's"])).toBe(`'cat' 'it'"'"'s'`);
  });

  it('keeps empty words and shell characters inert', () => {
    expect(quoteForRemote(['echo', '', '$(id)', 'a;b', '`x`'])).toBe(`'echo' '' '$(id)' 'a;b' '\`x\`'`);
  });

  it.each([
    [['echo', "'", '; touch /tmp/pwned ;']],
    [["x'"]],
    [["'''"]],
    [['grep', "it's", 'a b', '"q"', '$HOME', '']],
  ])('never writes a backslash, even when wrapped twice: %j', (argv) => {
    const once = quoteForRemote(argv);
    expect(once).not.toContain('\\');
    expect(quoteForRemote(['sh', '-c', once])).not.toContain('\\');
  });

  it('round-trips through parseLine', () => {
    const argv = ['grep', "it's", 'a b', '"q"', '$HOME', '', "'''", ';&|<>()#'];
    expect(parseLine(quoteForRemote(argv))).toEqual({ ok: true, stages: [S(...argv)] });
  });

  it.each([
    ['a backslash', 'x\\y', /backslash/],
    ['an exclamation mark', 'hi!', /exclamation mark/],
    ['a newline', 'a\nb', /newline/],
    ['an escape code', 'a\u001b[31m', /control character/],
    ['NUL', 'a\u0000b', /control character/],
    ['DEL', 'a\u007fb', /control character/],
    ['a C1 control', 'a\u009bb', /control character/],
  ])('refuses a word with %s', (_name, word, reason) => {
    expect(() => quoteForRemote(['echo', word])).toThrow(reason);
  });
});
