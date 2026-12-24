import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (n: string) => readFileSync(path.resolve(here, '../../../skills/app', n, 'SKILL.md'), 'utf-8');

describe('answer fixes from the acceptance rerun', () => {
  const both = ['answering-account-questions', 'health-and-troubleshooting'];

  it('bucket totals come from the app tool', () => {
    const t = read('answering-account-questions');
    for (const w of ['count_object_storage_buckets', 'total_buckets', 'never add counts yourself']) expect(t, w).toContain(w);
  });

  for (const name of both) {
    it(`${name}: volume claims not Bound include Terminating and Pending`, () => {
      const t = read(name);
      for (const w of ['oc get pvc -A', 'Terminating', 'Pending', 'every claim']) expect(t, w).toContain(w);
    });

    it(`${name}: node roles come from oc get nodes before saying they cannot be read`, () => {
      const t = read(name);
      expect(t).toContain('oc get nodes');
      expect(t).toMatch(/before you say/);
    });
  }

  it('answering: with no region targeted, set it yourself or search every region, and never ask the user to', () => {
    const t = read('answering-account-questions');
    for (const w of ['ibmcloud target -r', 'no card', 'every region', 'ibmcloud regions', 'never ask the user to set a region']) expect(t, w).toContain(w);
  });

  it('answering: the JSON cluster list names each provider, because without one it shows only classic clusters', () => {
    const t = read('answering-account-questions');
    for (const w of ['ibmcloud ks clusters --provider vpc-gen2 --output json', '--provider classic', '--provider satellite', 'only classic clusters']) expect(t, w).toContain(w);
  });
});
