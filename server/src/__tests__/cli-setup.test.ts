import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { main, type Io } from '../cli/aa.js';
import { terminalPrompter, type Prompter } from '../cli/setup.js';
import { ConfigError, type LocalConfig } from '../local/config.js';
import type { Keychain, StoredKey } from '../local/keychain.js';

const WRITE = 'sentinel-setup-write-1111';
const READ = 'sentinel-setup-read-2222';
const MODEL = 'sentinel-setup-model-3333';

function fakeKeychain(initial: Partial<Record<StoredKey, string>> = {}) {
  const stored = new Map<string, string>(Object.entries(initial));
  const kc: Keychain = {
    label: 'the test keychain',
    get: (n) => stored.get(n),
    set: (n, v) => void stored.set(n, v),
  };
  return { kc, stored };
}

/** Answers prompts from a script, and records each prompt with the text written before it. */
function scripted(answers: (string | undefined)[], out: string[]) {
  const asked: { prompt: string; before: string; hidden: boolean }[] = [];
  const next = (hidden: boolean) => async (q: string) => {
    asked.push({ prompt: q, before: out.join(''), hidden });
    out.push(q);
    return answers.shift();
  };
  const prompter: Prompter = { line: next(false), secret: next(true) };
  return { prompter, asked };
}

function harness(opts: { env?: Record<string, string>; answers?: (string | undefined)[]; tty?: boolean; keychain?: Io['keychain'] } = {}) {
  const out: string[] = [];
  const { prompter, asked } = scripted(opts.answers ?? [], out);
  const kc = fakeKeychain();
  const started: LocalConfig[] = [];
  const io: Io = {
    env: opts.env ?? {},
    stdout: { write: (s: string) => (out.push(s), true) },
    stderr: { write: (s: string) => (out.push(s), true) },
    stdin: new PassThrough(),
    isTTY: opts.tty ?? true,
    stdoutIsTTY: opts.tty ?? true,
    keychain: opts.keychain ?? kc.kc,
    prompter,
    startLocal: async (config) => {
      started.push(config);
      throw new ConfigError('stopped by the test');
    },
  };
  return { io, out, text: () => out.join(''), asked, stored: kc.stored, started };
}

describe('aa setup (issue 206)', () => {
  it('asks for the write key, the read key and one model key, hidden, with the steps first, and stores them', async () => {
    const h = harness({ answers: [WRITE, READ, '2', MODEL] });
    const code = await main(['setup'], h.io);
    expect(code).toBe(0);
    expect(Object.fromEntries(h.stored)).toEqual({ IC_API_KEY: WRITE, IC_API_KEY_READ: READ, OPENROUTER_API_KEY: MODEL });
    const keyPrompts = h.asked.filter((a) => a.hidden);
    expect(keyPrompts.map((a) => a.prompt)).toEqual([
      expect.stringContaining('IC_API_KEY'),
      expect.stringContaining('IC_API_KEY_READ'),
      expect.stringContaining('OPENROUTER_API_KEY'),
    ]);
    // The steps from aa help keys come before each prompt.
    expect(keyPrompts[0]!.before).toContain('Manage > Access (IAM) > API keys');
    expect(keyPrompts[1]!.before).toContain('service-api-key-create');
    expect(keyPrompts[2]!.before).toContain('https://openrouter.ai/keys');
    // The model choice is not a key, so it is a visible prompt.
    expect(h.asked.find((a) => !a.hidden)!.prompt).toMatch(/Claude.*OpenRouter.*Bob/s);
    for (const k of [WRITE, READ, MODEL]) expect(h.text()).not.toContain(k);
    expect(h.text()).toContain('aa doctor');
  });

  it('refuses a read key that is the same as the write key', async () => {
    const h = harness({ answers: [WRITE, WRITE, '1', MODEL] });
    const code = await main(['setup'], h.io);
    expect(code).toBe(2);
    expect(h.stored.has('IC_API_KEY_READ')).toBe(false);
    expect(h.text()).toMatch(/same key/);
    expect(h.text()).toMatch(/Still missing: IC_API_KEY_READ/);
    expect(h.text()).not.toContain(WRITE);
  });

  it('Enter keeps a key that is already set, and nothing is stored for it', async () => {
    const h = harness({ env: { IC_API_KEY: WRITE }, answers: ['', READ, '', ''] });
    const code = await main(['setup'], h.io);
    expect(h.stored.has('IC_API_KEY')).toBe(false);
    expect(h.text()).toMatch(/IC_API_KEY is already set/);
    // No model key was chosen, so one is still missing.
    expect(code).toBe(2);
    expect(h.text()).toMatch(/Still missing: a model key/);
  });

  it('stops when the input ends, and says what was stored', async () => {
    const h = harness({ answers: [WRITE, undefined] });
    const code = await main(['setup'], h.io);
    expect(code).toBe(1);
    expect(h.stored.get('IC_API_KEY')).toBe(WRITE);
    expect(h.text()).toMatch(/Setup stopped/);
  });

  it('never prompts without a terminal', async () => {
    const h = harness({ tty: false });
    const code = await main(['setup'], h.io);
    expect(code).toBe(2);
    expect(h.asked).toEqual([]);
    expect(h.text()).toMatch(/terminal/);
  });

  it('with no keychain, says why and what to do instead', async () => {
    const h = harness({ keychain: { unavailable: 'No keychain here; use a .env file (chmod 600).' } });
    const code = await main(['setup'], h.io);
    expect(code).toBe(2);
    expect(h.asked).toEqual([]);
    expect(h.text()).toContain('No keychain here');
  });
});

describe('first start (issue 206)', () => {
  it('aa ask with no keys at a terminal runs setup first, then starts with the stored keys', async () => {
    const h = harness({ answers: [WRITE, READ, '1', MODEL] });
    await main(['ask', 'how many VPCs?'], h.io);
    expect(h.text()).toMatch(/aa setup/);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.keys).toEqual({ ibm: WRITE, ibmRead: READ, anthropic: MODEL });
    expect(h.text()).not.toContain(MODEL);
  });

  it('a later start reads the keys from the keychain and asks nothing', async () => {
    const h = harness();
    h.stored.set('IC_API_KEY', WRITE).set('IC_API_KEY_READ', READ).set('ANTHROPIC_API_KEY', MODEL);
    await main(['ask', 'q'], h.io);
    expect(h.asked).toEqual([]);
    expect(h.started[0]!.keys).toEqual({ ibm: WRITE, ibmRead: READ, anthropic: MODEL });
  });

  it('without a terminal it never prompts and fails with the plain message', async () => {
    const h = harness({ tty: false });
    const code = await main(['ask', 'q'], h.io);
    expect(code).toBe(2);
    expect(h.asked).toEqual([]);
    expect(h.text()).toMatch(/IC_API_KEY is not set\. Run aa setup/);
  });

  it('with no --model, aa ask uses the model that has a key; an explicit --model without its key is still an error', async () => {
    const h = harness();
    h.stored.set('IC_API_KEY', WRITE).set('IC_API_KEY_READ', READ).set('OPENROUTER_API_KEY', MODEL);
    await main(['ask', 'q'], h.io);
    expect(h.started).toHaveLength(1);
    const e = harness();
    e.stored.set('IC_API_KEY', WRITE).set('IC_API_KEY_READ', READ).set('OPENROUTER_API_KEY', MODEL);
    expect(await main(['ask', 'q', '--model', 'claude'], e.io)).toBe(2);
    expect(e.text()).toMatch(/No Anthropic key/);
  });

  it('names the model it picked, and why, on stderr only, when --model was not given', async () => {
    const h = harness({ env: { IC_API_KEY: WRITE, IC_API_KEY_READ: READ, OPENROUTER_API_KEY: MODEL } });
    h.stored.set('BOB_API_KEY', 'sentinel-bob-4444');
    const stdout: string[] = [];
    const stderr: string[] = [];
    h.io.stdout = { write: (x: string) => (stdout.push(x), true) };
    h.io.stderr = { write: (x: string) => (stderr.push(x), true) };
    await main(['ask', 'q', '--json'], h.io);
    expect(stderr.join('')).toMatch(/Using OpenRouter because no Claude key is set; use --model to choose/);
    expect(stdout.join('')).not.toMatch(/Using OpenRouter/);
    const quiet = harness({ env: { IC_API_KEY: WRITE, IC_API_KEY_READ: READ, OPENROUTER_API_KEY: MODEL } });
    await main(['ask', 'q', '--model', 'openrouter'], quiet.io);
    expect(quiet.text()).not.toMatch(/Using OpenRouter/);
  });

  it('--json never prompts', async () => {
    const h = harness();
    const code = await main(['ask', 'q', '--json'], h.io);
    expect(code).toBe(2);
    expect(h.asked).toEqual([]);
  });

  it('aa chat and aa (no command) also run setup first at a terminal', async () => {
    for (const argv of [['chat'], []]) {
      const h = harness({ answers: [WRITE, READ, '3', MODEL] });
      await main(argv, h.io);
      expect(h.started[0]?.keys).toEqual({ ibm: WRITE, ibmRead: READ, bob: MODEL });
    }
  });
});

describe('aa doctor and the keychain', () => {
  it('a key only in the keychain shows as set, from the keychain', async () => {
    const h = harness();
    h.stored.set('IC_API_KEY', WRITE).set('IC_API_KEY_READ', READ);
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 500 }));
    h.io.fetch = fetchSpy as never;
    await main(['doctor'], h.io);
    expect(h.text()).toMatch(/IBM Cloud\s+set \(IC_API_KEY, from the keychain\)/);
    expect(h.text()).toMatch(/IBM Cloud read\s+set \(IC_API_KEY_READ, from the keychain\)/);
    expect(h.text()).not.toContain(WRITE);
  });

  it('a missing key: doctor says to run aa setup', async () => {
    const h = harness();
    h.io.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as never;
    await main(['doctor'], h.io);
    expect(h.text()).toMatch(/Run aa setup/);
  });
});

describe('terminalPrompter', () => {
  function fakeTty() {
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (b: boolean) => void };
    stdin.isTTY = true;
    const raw: boolean[] = [];
    stdin.setRawMode = (b: boolean) => void raw.push(b);
    const written: string[] = [];
    const stdout = { write: (s: string) => (written.push(s), true) };
    return { stdin, stdout, raw, written };
  }

  it('reads a secret without echoing it, handles backspace, and restores the terminal', async () => {
    const t = fakeTty();
    const p = terminalPrompter(t.stdin, t.stdout);
    const answer = p.secret('Key: ');
    t.stdin.write('sec');
    t.stdin.write('x\u007fret\r');
    expect(await answer).toBe('secret');
    expect(t.written.join('')).toBe('Key: \n');
    expect(t.raw).toEqual([true, false]);
  });

  it('Ctrl-C ends the secret prompt with nothing', async () => {
    const t = fakeTty();
    const answer = terminalPrompter(t.stdin, t.stdout).secret('Key: ');
    t.stdin.write('abc\u0003');
    expect(await answer).toBeUndefined();
    expect(t.raw).toEqual([true, false]);
  });

  it('a pasted key followed by Enter in one chunk is read whole', async () => {
    const t = fakeTty();
    const answer = terminalPrompter(t.stdin, t.stdout).secret('Key: ');
    t.stdin.write(`${MODEL}\n`);
    expect(await answer).toBe(MODEL);
  });
});

describe('aa doctor offers installs only at a terminal', () => {
  it('without a terminal it never asks', async () => {
    const h = harness({ tty: false });
    h.io.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as never;
    h.io.env = { PATH: '' };
    const installs: string[][] = [];
    h.io.runInstall = async (argv) => (installs.push(argv), 0);
    await main(['doctor'], h.io);
    expect(h.asked).toEqual([]);
    expect(installs).toEqual([]);
  });
});
