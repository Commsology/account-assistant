import { describe, expect, it } from 'vitest';
import { verificationLabel } from '../corpus/marks.js';
import type { Entry } from '../corpus/types.js';

const e = (over: Partial<Entry>): Entry =>
  ({ id: 'rovs:cluster', title: 't', summary: '', when_to_use: '', type: 'deployable', tags: [], source: { kind: 'built-in' }, verification: 'documented', last_checked: '2026-11-02', ...over }) as Entry;

describe('verificationLabel', () => {
  it('mark wins; documented without a mark reads "not yet built for real"', () => {
    const marks = [{ entry_id: 'rovs:cluster', date: '2026-11-05', deployment_id: 'd1' }];
    expect(verificationLabel(e({}), marks)).toBe('built for real on 2026-11-05');
    expect(verificationLabel(e({}), [])).toBe('not yet built for real');
    expect(verificationLabel(e({}), [{ entry_id: 'other', date: '2026-11-05', deployment_id: 'd2' }])).toBe('not yet built for real');
  });
  it('other levels read as they are', () => {
    expect(verificationLabel(e({ verification: 'plan-tested' }), [])).toBe('plan-tested');
  });
});
