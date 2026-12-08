import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCurated } from '../corpus/curated.js';
import { entrySchema, type Entry } from '../corpus/types.js';
import { ageNote, checkedNote, retestList } from '../corpus/checked.js';
import { corpusTools } from '../tools/corpus.js';
import type { Corpus } from '../corpus/service.js';
import type { ToolContext } from '../tools/types.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../corpus/curated');
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/curated-builtin');
const [BUILT_IN] = loadCurated(FIXTURE);

const WITH = { cli: 'ibmcloud', plugin: 'vpc-infrastructure', version: '1.2.3', service: 'VPC' };
const raw = (over: Record<string, unknown> = {}) => ({ ...BUILT_IN, ...over });
const entry = (over: Partial<Entry> = {}): Entry => ({ ...BUILT_IN, ...over }) as Entry;

describe('checked_with and retest: schema', () => {
  it('accepts the CLI, plugin, version and service an entry was checked against, and a re-test trigger', () => {
    expect(entrySchema.safeParse(raw({ checked_with: WITH, retest: { on_version_change: true, by: '2027-01-31' } })).success).toBe(true);
    expect(entrySchema.safeParse(raw({ checked_with: { cli: 'Cohesity CLI', version: '7.1', service: 'Cohesity DataProtect' } })).success).toBe(true);
  });

  it('rejects a missing version or service, a bad date, an unknown field, and a re-test on version change with nothing to compare', () => {
    expect(entrySchema.safeParse(raw({ checked_with: { cli: 'ibmcloud', service: 'VPC' } })).success).toBe(false);
    expect(entrySchema.safeParse(raw({ checked_with: { ...WITH, service: '' } })).success).toBe(false);
    expect(entrySchema.safeParse(raw({ checked_with: WITH, retest: { on_version_change: true, by: '31 Jan 2027' } })).success).toBe(false);
    expect(entrySchema.safeParse(raw({ checked_with: { ...WITH, extra: 1 } })).success).toBe(false);
    expect(entrySchema.safeParse(raw({ retest: { on_version_change: true } })).success).toBe(false);
  });

  it('every curated entry that has either field passes, and a version is never filled by guess', () => {
    const entries = loadCurated(DIR);
    for (const e of entries.filter((x) => x.checked_with)) expect(e.checked_with!.version, e.id).not.toBe('');
    expect(entries.find((e) => e.id === 'kb:backup-dr:cohesity-defender-names-and-support')?.checked_with).toEqual({ cli: 'Cohesity CLI', version: '7.1', service: 'Cohesity DataProtect' });
  });
});

describe('what a reader is told about when and against what an entry was checked', () => {
  it('names the version and service, or says "version not recorded"', () => {
    expect(checkedNote(entry({ checked_with: WITH, last_checked: '2026-10-30' }))).toBe('Checked 2026-10-30 against ibmcloud plugin vpc-infrastructure 1.2.3 (VPC).');
    expect(checkedNote(entry({ checked_with: { cli: 'Cohesity CLI', version: '7.1', service: 'Cohesity DataProtect' }, last_checked: '2026-10-30' }))).toBe('Checked 2026-10-30 against Cohesity CLI 7.1 (Cohesity DataProtect).');
    expect(checkedNote(entry({ last_checked: '2026-10-30' }))).toBe('Checked 2026-10-30; version not recorded.');
  });

  it('gives an age only for a fact past its re-test date', () => {
    const e = entry({ checked_with: WITH, last_checked: '2026-10-30', retest: { on_version_change: false, by: '2026-11-30' } });
    expect(ageNote(e, new Date('2026-11-30T12:00:00Z'))).toBeNull();
    expect(ageNote(e, new Date('2026-12-04T12:00:00Z'))).toBe('This fact is past its re-test date (2026-11-30): it was checked 35 days ago, on 2026-10-30. It may be out of date; say so when you use it.');
    expect(ageNote(entry({ last_checked: '2026-10-30' }), new Date('2030-01-01'))).toBeNull();
  });
});

describe('read_corpus_entry shows the check and the age', () => {
  const read = async (e: Entry, now: string) => {
    const corpus = { ready: async () => {}, get: () => e, sourceDeps: () => ({}) } as unknown as Corpus;
    const tool = corpusTools(corpus, undefined, () => new Date(now)).find((t) => t.name === 'read_corpus_entry')!;
    const r = await tool.run({ signal: new AbortController().signal, emit: () => {} } as unknown as ToolContext, { id: e.id });
    return r.data as { checked_note: string; age_note?: string };
  };

  it('an old fact shows its age when it is read, and a fact with no version says so', async () => {
    const old = await read(entry({ checked_with: WITH, last_checked: '2026-10-30', retest: { on_version_change: false, by: '2026-11-30' } }), '2026-12-04T00:00:00Z');
    expect(old.checked_note).toContain('1.2.3');
    expect(old.age_note).toMatch(/past its re-test date \(2026-11-30\).*35 days ago/);
    const plain = await read(entry({ last_checked: '2026-10-30' }), '2026-12-04T00:00:00Z');
    expect(plain.checked_note).toBe('Checked 2026-10-30; version not recorded.');
    expect(plain.age_note).toBeUndefined();
  });
});

describe('the re-test list', () => {
  const installed = new Map([['vpc-infrastructure', '1.4.0'], ['code-engine', '1.64.2']]);
  const facts = [
    entry({ id: 'a', checked_with: WITH, retest: { on_version_change: true } }),
    entry({ id: 'same', checked_with: { ...WITH, version: '1.4.0' }, retest: { on_version_change: true } }),
    entry({ id: 'no-trigger', checked_with: WITH }),
    entry({ id: 'no-plugin', checked_with: { cli: 'Cohesity CLI', version: '7.1', service: 'x' }, retest: { on_version_change: true } }),
    entry({ id: 'not-installed', checked_with: { ...WITH, plugin: 'tg' }, retest: { on_version_change: true } }),
    entry({ id: 'none' }),
  ];

  it('lists a fact whose recorded plugin version differs from the installed one, and no other', () => {
    expect(retestList(facts, installed)).toEqual([{ id: 'a', plugin: 'vpc-infrastructure', checked: '1.2.3', installed: '1.4.0' }]);
  });
});
