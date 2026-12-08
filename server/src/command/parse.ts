// Command-line parser for run_command (plan 8, decision 2).
//
// One pass over the characters with three states: plain, single-quoted and double-quoted. It splits a line into
// pipe stages of literal words and output redirects, and refuses every shell feature it cannot sort safely. It never
// expands anything: what it returns is exactly what the runner will execute, without a shell. It does not decide
// whether a command is a read; the command table does that.

export type Redirect = { fd: 1 | 2; op: '>' | '>>'; target: string } | { fd: 2; op: 'merge' };
export type Stage = { argv: string[]; redirects: Redirect[] };
export type Parsed = { ok: true; stages: Stage[] } | { ok: false; reason: string };

export const MAX_LINE = 8000;

// Each reason holds one distinct fragment that tests and callers can match on. Reasons never echo the line.
const REASON = {
  tooLong: 'The command line is too long (more than 8,000 characters).',
  oneLine: 'Write the command on one line.',
  chaining: 'Run one command line at a time: ;, &&, || and & are not supported (a pipe | is).',
  variables: "Shell variables are not supported ($NAME, ${NAME}, $'…' or NAME=value before a command). Write the value itself.",
  substitution: 'Command substitution is not supported ($(…) or backticks). Run the inner command first.',
  input: 'Input redirection is not supported (<, <<, <<< or <(…)). Pass the file as an argument.',
  subshell: 'Subshells and parentheses are not supported. Quote a ( or ) that is part of a word.',
  comment: 'Comments are not supported. Quote a # that is part of a word.',
  unclosed: 'The command has an unclosed quote.',
  empty: 'The command line has an empty command (check the pipes).',
  control: 'The command contains a control character (for example NUL or an escape code).',
  invisible: 'The command contains an invisible, text-direction or invalid character.',
  output: 'Only these output redirections are supported: > file, >> file, 2> file, 2>> file and 2>&1.',
  target: 'A redirection needs a file name.',
  backslash: 'A command cannot end with a backslash.',
  duplicate: 'Each output can be redirected only once per command.',
} as const;

type Mode = 'plain' | 'single' | 'double';
type Assign = 'name' | 'plus' | 'bracket' | 'close' | 'yes' | 'no';
type Word = { text: string; started: boolean; quoted: boolean; assign: Assign; nameLen: number };

const FORMAT_CHAR = /^\p{Cf}$/u; // tested against one character at a time, never the whole line
const BLANK = new Set([' ', '\t']);
const WORD_END = new Set([' ', '\t', '|', ';', '&', '<', '>', '(', ')']);

class Refusal {
  constructor(readonly reason: string) {}
}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

// Characters refused wherever they appear. A newline is allowed only inside single quotes (decision 2).
function checkChar(ch: string, mode: Mode): void {
  const cp = ch.codePointAt(0)!;
  if (ch === '\n') {
    if (mode !== 'single') refuse(REASON.oneLine);
    return;
  }
  if (cp === 0x0d || cp === 0x85 || cp === 0x2028 || cp === 0x2029) refuse(REASON.oneLine);
  if (ch === '\t') return;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) refuse(REASON.control);
  if ((cp >= 0xd800 && cp <= 0xdfff) || FORMAT_CHAR.test(ch)) refuse(REASON.invisible);
}

const isNameStart = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
const isDigit = (ch: string) => ch >= '0' && ch <= '9';

// Tracks whether a word is a shell assignment (NAME=, NAME+= or NAME[i]=), from its unquoted characters.
function stepAssign(w: Word, ch: string): void {
  switch (w.assign) {
    case 'name':
      if (isNameStart(ch) || (w.nameLen > 0 && isDigit(ch))) w.nameLen++;
      else if (w.nameLen > 0 && ch === '=') w.assign = 'yes';
      else if (w.nameLen > 0 && ch === '+') w.assign = 'plus';
      else if (w.nameLen > 0 && ch === '[') w.assign = 'bracket';
      else w.assign = 'no';
      return;
    case 'plus':
      w.assign = ch === '=' ? 'yes' : 'no';
      return;
    case 'bracket':
      if (ch === ']') w.assign = 'close';
      return;
    case 'close':
      if (ch === '=') w.assign = 'yes';
      else if (ch === '+') w.assign = 'plus';
      else if (ch !== ']') w.assign = 'bracket';
      return;
    default:
      return;
  }
}

function markQuoted(w: Word): void {
  w.started = true;
  w.quoted = true;
  if (w.assign === 'name' || w.assign === 'plus') w.assign = 'no';
  else if (w.assign === 'close') w.assign = 'bracket';
}

const newWord = (): Word => ({ text: '', started: false, quoted: false, assign: 'name', nameLen: 0 });

function tokenize(line: string): Stage[] {
  const chars = Array.from(line);
  const stages: Stage[] = [];
  let argv: string[] = [];
  let redirects: Redirect[] = [];
  let pending: { fd: 1 | 2; op: '>' | '>>' } | null = null;
  let w = newWord();
  let mode: Mode = 'plain';

  const addRedirect = (r: Redirect) => {
    if (redirects.some((x) => x.fd === r.fd)) refuse(REASON.duplicate);
    redirects.push(r);
  };

  const endWord = () => {
    if (!w.started) return;
    if (pending) {
      if (w.text === '') refuse(REASON.target);
      addRedirect({ fd: pending.fd, op: pending.op, target: w.text });
      pending = null;
    } else {
      if (argv.length === 0 && w.assign === 'yes') refuse(REASON.variables);
      argv.push(w.text);
    }
    w = newWord();
  };

  const endStage = () => {
    endWord();
    if (pending) refuse(REASON.target);
    if (argv.length === 0 || argv[0] === '') refuse(REASON.empty);
    stages.push({ argv, redirects });
    argv = [];
    redirects = [];
  };

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];
    checkChar(ch, mode);

    if (mode === 'single') {
      if (ch === "'") mode = 'plain';
      else w.text += ch;
      continue;
    }

    if (mode === 'double') {
      if (ch === '"') mode = 'plain';
      else if (ch === '$') refuse(next === '(' ? REASON.substitution : REASON.variables);
      else if (ch === '`') refuse(REASON.substitution);
      else if (ch === '\\' && (next === '$' || next === '`' || next === '"' || next === '\\')) {
        w.text += next;
        i++;
      } else w.text += ch;
      continue;
    }

    if (BLANK.has(ch)) {
      endWord();
      continue;
    }
    switch (ch) {
      case "'":
        markQuoted(w);
        mode = 'single';
        continue;
      case '"':
        markQuoted(w);
        mode = 'double';
        continue;
      case '\\':
        if (next === undefined) refuse(REASON.backslash);
        checkChar(next, 'plain');
        markQuoted(w);
        w.text += next;
        i++;
        continue;
      case '$':
        refuse(next === '(' ? REASON.substitution : REASON.variables);
      case '`':
        refuse(REASON.substitution);
      case '(':
      case ')':
        refuse(REASON.subshell);
      case ';':
        refuse(REASON.chaining);
      case '&':
        refuse(next === '>' ? REASON.output : REASON.chaining);
      case '<':
        refuse(REASON.input);
      case '#':
        if (!w.started) refuse(REASON.comment);
        break;
      case '|':
        endWord();
        if (pending) refuse(REASON.target);
        if (next === '&') refuse(REASON.output);
        if (argv.length === 0) refuse(REASON.empty);
        if (next === '|') refuse(REASON.chaining);
        endStage();
        continue;
      case '>': {
        let fd: 1 | 2 = 1;
        if (w.started && !w.quoted && Array.from(w.text).every(isDigit)) {
          if (w.text !== '1' && w.text !== '2') refuse(REASON.output);
          fd = w.text === '1' ? 1 : 2;
          w = newWord();
        } else endWord();
        if (pending) refuse(REASON.target);
        let op: '>' | '>>' = '>';
        if (next === '>') {
          op = '>>';
          i++;
        }
        const after = chars[i + 1];
        if (after === '|') refuse(REASON.output);
        if (after === '&') {
          const end = chars[i + 3];
          if (op === '>' && fd === 2 && chars[i + 2] === '1' && (end === undefined || WORD_END.has(end))) {
            addRedirect({ fd: 2, op: 'merge' });
            i += 2;
            continue;
          }
          refuse(REASON.output);
        }
        pending = { fd, op };
        continue;
      }
    }
    w.started = true;
    w.text += ch;
    stepAssign(w, ch);
  }

  if (mode !== 'plain') refuse(REASON.unclosed);
  endStage();
  return stages;
}

export function parseLine(line: string): Parsed {
  if (line.length > MAX_LINE) return { ok: false, reason: REASON.tooLong };
  try {
    return { ok: true, stages: tokenize(line) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, reason: e.reason };
    throw e;
  }
}

// Quotes each word for a remote shell: 'word', with each ' written as '"'"'. The output never holds a backslash, so
// it means the same in sh, bash, zsh and fish, even when quoted again. Words that a shell could still read
// differently are refused: a backslash, ! (history expansion in an interactive csh or bash), a newline or any
// control character.
function remoteWordProblem(word: string): string | null {
  for (const ch of word) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') return 'a backslash';
    if (ch === '!') return 'an exclamation mark';
    if (ch === '\n') return 'a newline';
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 'a control character';
  }
  return null;
}

export function quoteForRemote(argv: string[]): string {
  for (const word of argv) {
    const problem = remoteWordProblem(word);
    if (problem) throw new Error(`A remote command cannot contain ${problem}.`);
  }
  return argv.map((word) => `'${word.split("'").join(`'"'"'`)}'`).join(' ');
}
