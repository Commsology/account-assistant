import { describe, expect, it } from 'vitest';
import { createLoopGuard, effectOf, MAX_FAILURES } from '../command/loopGuard.js';
import type { PathContext } from '../command/paths.js';

const ctx: PathContext = { workDir: '/tmp/aa-w', home: '/tmp/aa-h', named: [], appHome: '/tmp/aa-a' };
const LINE = 'ibmcloud is instance 0717-abc --output json';

describe('repeated failures', () => {
  it('blocks a line only after it has failed three times', () => {
    const g = createLoopGuard();
    expect(MAX_FAILURES).toBe(3);
    expect(g.noteResult('c1', LINE, false)).toBe(1);
    expect(g.noteResult('c1', LINE, false)).toBe(2);
    expect(g.blocked('c1', LINE)).toBe(false);
    expect(g.noteResult('c1', LINE, false)).toBe(3);
    expect(g.blocked('c1', LINE)).toBe(true);
  });

  it('counts the same line written with different spacing as one', () => {
    const g = createLoopGuard();
    for (const l of [LINE, `  ${LINE}`, LINE.replace(/ /g, '  ')]) g.noteResult('c1', l, false);
    expect(g.blocked('c1', LINE)).toBe(true);
  });

  it('a success resets that line only', () => {
    const g = createLoopGuard();
    g.noteResult('c1', LINE, false);
    g.noteResult('c1', LINE, false);
    g.noteResult('c1', 'ibmcloud is vpcs', false);
    g.noteResult('c1', LINE, true);
    g.noteResult('c1', LINE, false);
    expect(g.blocked('c1', LINE)).toBe(false);
    expect(g.noteResult('c1', 'ibmcloud is vpcs', false)).toBe(2);
  });

  it('keeps a separate count for each conversation', () => {
    const g = createLoopGuard();
    for (let i = 0; i < 3; i++) g.noteResult('c1', LINE, false);
    expect(g.blocked('c1', LINE)).toBe(true);
    expect(g.blocked('c2', LINE)).toBe(false);
  });

  it('reports a stop once, until the next stop', () => {
    const g = createLoopGuard();
    expect(g.takeStopped('c1')).toBe(false);
    g.markStopped('c1');
    expect(g.takeStopped('c1')).toBe(true);
    expect(g.takeStopped('c1')).toBe(false);
  });
});

describe('declined changes', () => {
  const effect = (l: string) => effectOf(l, ctx);

  it('a declined change is found again with its flags in another order, other quoting or another output option', () => {
    const g = createLoopGuard();
    g.noteDecline('c1', [effect('oc delete pod web-1 -n shop')]);
    for (const l of ['oc -n shop delete pod web-1', 'oc delete pod "web-1" -n \'shop\'', 'oc delete pod web-1 -n shop -o name']) {
      expect(g.declined('c1', effect(l)), l).toBe(true);
    }
  });

  it('treats ibmcloud plugin aliases, flag dashes, and a force option as the same change', () => {
    const g = createLoopGuard();
    g.noteDecline('c1', [effect('ibmcloud is instance-delete 0717-abc')]);
    expect(g.declined('c1', effect('ibmcloud infrastructure-service instance-delete 0717-abc -f'))).toBe(true);
    expect(g.declined('c1', effect('ibmcloud is instance-delete 0717-abc --force --output json'))).toBe(true);
  });

  it('does not block a different target, verb or command family', () => {
    const g = createLoopGuard();
    g.noteDecline('c1', [effect('ibmcloud is instance-delete 0717-abc')]);
    for (const l of ['ibmcloud is instance-delete 0717-xyz', 'ibmcloud is instance-stop 0717-abc', 'oc delete pod 0717-abc']) {
      expect(g.declined('c1', effect(l)), l).toBe(false);
    }
  });

  it('keeps declines per conversation', () => {
    const g = createLoopGuard();
    g.noteDecline('c1', [effect('ibmcloud is instance-delete 0717-abc')]);
    expect(g.declined('c2', effect('ibmcloud is instance-delete 0717-abc'))).toBe(false);
  });
});
