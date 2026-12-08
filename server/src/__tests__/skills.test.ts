import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadSkills } from '../skills/load.js';
import { createSkillReads, readSkillTool } from '../tools/skills.js';
import { toAnthropicTools } from '../tools/registry.js';
import type { ToolContext } from '../tools/types.js';
import { writeDesignDocumentTool } from '../tools/designDoc.js';
import { writeAsIsTool } from '../tools/asIs.js';
import { runCommandTool, createRanReads } from '../tools/runCommand.js';
import { createCorpusReads } from '../tools/remote.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const skillsRoot = path.join(root, 'skills');
const ctx = {} as ToolContext;

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skills-'));
  mkdirSync(path.join(dir, 'demo/references'), { recursive: true });
  writeFileSync(path.join(dir, 'demo/SKILL.md'), '---\nname: demo\ndescription: >\n  Use when testing. Second sentence.\n---\n\nBody of demo.\n');
  writeFileSync(path.join(dir, 'demo/references/notes.md'), 'Reference notes.');
  writeFileSync(path.join(dir, 'demo/references/data.json'), '{}');
  writeFileSync(path.join(dir, 'secret.md'), 'outside the skill');
  symlinkSync(path.join(dir, 'secret.md'), path.join(dir, 'demo/references/link.md'));
  return dir;
}

describe('shipped skills', () => {
  it('loads every shipped skill with a use-when line', () => {
    const skills = loadSkills(skillsRoot);
    expect(skills).toHaveLength(17);
    for (const s of skills) {
      expect(s.name).toMatch(/^[a-z0-9-]+$/);
      expect(s.useWhen.length).toBeGreaterThan(10);
      expect(s.useWhen.length).toBeLessThanOrEqual(300);
    }
    expect(skills.map((s) => s.name)).toEqual(
      expect.arrayContaining(['ibm-cloud-vpc', 'juniper-vsrx', 'answering-account-questions', 'writing-an-sdd', 'proposing-a-change', 'health-and-troubleshooting', 'cost-questions', 'migration-and-dr-planning', 'security-and-compliance-review']),
    );
  });

  it('takes the first sentence of the description as the use-when line', () => {
    const [s] = loadSkills(fixture());
    expect(s).toMatchObject({ name: 'demo', useWhen: 'Use when testing.' });
  });

  it('read_skill reads SKILL.md by default', async () => {
    const tool = readSkillTool(loadSkills(fixture()));
    expect(tool.name).toBe('read_skill');
    const r = await tool.run(ctx, { name: 'demo' });
    expect(r.data).toMatchObject({ name: 'demo', path: 'SKILL.md' });
    expect((r.data as { text: string }).text).toContain('Body of demo.');
  });

  it('read_skill reads a reference file', async () => {
    const tool = readSkillTool(loadSkills(fixture()));
    const r = await tool.run(ctx, { name: 'demo', path: 'references/notes.md' });
    expect(r.data).toMatchObject({ path: 'references/notes.md', text: 'Reference notes.' });
  });

  it('read_skill refuses .. and non-.md files and unknown skills', async () => {
    const tool = readSkillTool(loadSkills(fixture()));
    for (const input of [
      { name: 'demo', path: '../secret.md' },
      { name: 'demo', path: 'references/../../secret.md' },
      { name: 'demo', path: '/etc/passwd.md' },
      { name: 'demo', path: 'references/data.json' },
      { name: 'demo', path: 'references/missing.md' },
      { name: 'demo', path: 'references/link.md' },
      { name: 'nope' },
    ]) {
      await expect(tool.run(ctx, input)).rejects.toThrow();
    }
  });

  it('read_skill cuts text at 60,000 characters and removes secret values', async () => {
    const dir = fixture();
    writeFileSync(path.join(dir, 'demo/references/big.md'), 'x'.repeat(70_000));
    writeFileSync(path.join(dir, 'demo/references/key.md'), 'use FAKE-KEY-VALUE-12345 here');
    const tool = readSkillTool(loadSkills(dir), ['FAKE-KEY-VALUE-12345']);
    const big = await tool.run(ctx, { name: 'demo', path: 'references/big.md' });
    expect((big.data as { text: string }).text.length).toBeLessThanOrEqual(60_500);
    const key = await tool.run(ctx, { name: 'demo', path: 'references/key.md' });
    expect((key.data as { text: string }).text).not.toContain('FAKE-KEY-VALUE-12345');
  });

  it('ships the ten domain skills, each with a SKILL.md, and nothing copies them from elsewhere', () => {
    const dirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== 'app').map((d) => d.name).sort();
    expect(dirs).toHaveLength(10);
    for (const d of dirs) expect(existsSync(path.join(skillsRoot, d, 'SKILL.md')), d).toBe(true);
    expect(existsSync(path.join(skillsRoot, 'SKILLS.json'))).toBe(false);
    expect(existsSync(path.join(skillsRoot, 'skills.txt'))).toBe(false);
    expect(existsSync(path.join(skillsRoot, '..', 'scripts', 'copy-skills.sh'))).toBe(false);
  });

  it('the app skills are short and say what the brief requires', () => {
    const read = (n: string) => readFileSync(path.join(skillsRoot, 'app', n, 'SKILL.md'), 'utf-8');
    const a = read('answering-account-questions');
    const w = read('writing-an-sdd');
    const p = read('proposing-a-change');
    for (const t of [a, w, p]) expect(t.split('\n').length).toBeLessThan(60);
    for (const s of ['run_command', "I couldn't check", 'jq length', 'wc -l', 'ibmcloud oc cluster config -c', '--output json']) expect(a).toContain(s);
    for (const s of ['query_audit', 'run_account_audit', 'inventory', 'relationships', 'dangling']) expect(a).toContain(s);
    for (const s of ['write_as_is_document', 'write_design_document', 'tested']) expect(w).toContain(s);
    for (const s of ['why', 'declined', 'approval note', 'list']) expect(p).toContain(s);
  });

  it('the app skills say to keep reads apart from changes and to answer from reads that ran', () => {
    const read = (n: string) => readFileSync(path.join(skillsRoot, 'app', n, 'SKILL.md'), 'utf-8');
    const a = read('answering-account-questions');
    const p = read('proposing-a-change');
    expect(a).toMatch(/run at once without a card/);
    expect(a).toMatch(/Never say "nothing has run" unless the result says so/);
    expect(p).toMatch(/Do not put reads in the same call as the change/);
  });

  it('read_skill is sent as a non-strict tool', () => {
    expect(toAnthropicTools([readSkillTool(loadSkills(skillsRoot))]).map((t) => t.strict)).toEqual([false]);
  });

  it('every shipped .md reads back byte for byte through read_skill', async () => {
    const skills = loadSkills(skillsRoot);
    const tool = readSkillTool(skills);
    const mds = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? mds(path.join(dir, e.name)) : e.name.endsWith('.md') ? [path.join(dir, e.name)] : []));
    let n = 0;
    for (const s of skills) {
      for (const f of mds(s.dir)) {
        const rel = path.relative(s.dir, f).split(path.sep).join('/');
        const original = readFileSync(f, 'utf-8');
        const { text } = (await tool.run(ctx, { name: s.name, path: rel })).data as { text: string };
        expect(original.length > 60_000 ? text.startsWith(original.slice(0, 60_000)) : text === original, `${s.name}/${rel}`).toBe(true);
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(41);
  });

  it('read_skill removes a real-looking key, a private key block and the user keys from a skill file', async () => {
    const dir = fixture();
    const gh = 'ghp_' + 'a1B2c3D4e5'.repeat(4);
    const ant = 'sk-ant-' + 'abcDEF123_'.repeat(3);
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIFAKEFAKEFAKE\n-----END PRIVATE KEY-----';
    writeFileSync(path.join(dir, 'demo/references/keys.md'), `a ${gh}\nb ${ant}\n${pem}\nc USERKEY-VALUE-999 d\nBearer exampletoken123 stays`);
    const tool = readSkillTool(loadSkills(dir), ['USERKEY-VALUE-999']);
    const { text } = (await tool.run(ctx, { name: 'demo', path: 'references/keys.md' })).data as { text: string };
    for (const bad of [gh, ant, 'MIIFAKEFAKEFAKE', 'USERKEY-VALUE-999']) expect(text).not.toContain(bad);
    expect(text).toContain('Bearer exampletoken123 stays');
  });

  it('cuts the use-when line at a word with an ellipsis when it is too long', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'skills-'));
    mkdirSync(path.join(dir, 'long'));
    writeFileSync(path.join(dir, 'long/SKILL.md'), `---\nname: long\ndescription: Use when ${'word '.repeat(100)}end.\n---\n`);
    const [s] = loadSkills(dir);
    expect(s.useWhen.length).toBeLessThanOrEqual(300);
    expect(s.useWhen.endsWith('word…')).toBe(true);
  });

  it('skips a file with no frontmatter or no name, and reads quoted and | descriptions', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'skills-'));
    const put = (d: string, body: string) => {
      mkdirSync(path.join(dir, d));
      writeFileSync(path.join(dir, d, 'SKILL.md'), body);
    };
    put('plain', '# no frontmatter\n');
    put('noname', '---\ndescription: Use when x.\n---\n');
    put('quoted', '---\nname: quoted\ndescription: "Use when quoted. More."\n---\n');
    put('block', '---\nname: block\ndescription: |\n  Use when a block.\n  Next line.\n---\n');
    put('empty', '---\nname: empty\n---\n');
    const got = Object.fromEntries(loadSkills(dir).map((s) => [s.name, s.useWhen]));
    expect(got).toEqual({ quoted: 'Use when quoted.', block: 'Use when a block.', empty: '' });
  });
});

describe('writing-an-sdd matches the design tool (Task 22)', () => {
  const text = readFileSync(path.join(skillsRoot, 'app', 'writing-an-sdd', 'SKILL.md'), 'utf-8');
  const design = writeDesignDocumentTool({ session: () => ({}) as never, ran: createRanReads(), reads: createCorpusReads() });
  const schema = toAnthropicTools([design])[0].input_schema as { properties: Record<string, { items?: { properties?: Record<string, unknown> } }> };

  it('names only tools that exist, and the fields of the cost and part inputs', () => {
    const real = new Set([
      design.name,
      writeAsIsTool({ session: () => ({}) as never, named: () => [], iamToken: async () => '', exact: [] }).name,
      runCommandTool({ session: () => ({}) as never, named: () => [], iamToken: async () => '', exact: [] }).name,
      'read_corpus_entry', 'search_corpus',
    ]);
    for (const m of text.matchAll(/`((?:write|run|read|search)_[a-z_]+)`/g)) expect(real, m[1]).toContain(m[1]);
    for (const f of Object.keys(schema.properties.costs!.items!.properties!)) expect(text, f).toContain(f);
    for (const f of ['corpus_entry', 'tested']) expect(text).toContain(f);
    expect(text).not.toContain('monthly_usd');
    expect(text.split('\n').length).toBeLessThan(60);
  });

  it('says a cost comes only from a command, and not from a corpus result', () => {
    expect(text).toMatch(/only from a command/i);
    expect(text).not.toMatch(/or a corpus result/);
  });
});


describe('read_skill notes what a conversation read', () => {
  it('records the skill under the conversation, and not a failed read', async () => {
    const dir = fixture();
    const reads = createSkillReads();
    const tool = readSkillTool(loadSkills(dir), [], reads);
    await tool.run({ conversationId: 'c1' } as ToolContext, { name: 'demo' });
    await expect(tool.run({ conversationId: 'c1' } as ToolContext, { name: 'nope' })).rejects.toThrow();
    expect(reads.names('c1')).toEqual(['demo']);
    expect(reads.names('c2')).toEqual([]);
  });
});
