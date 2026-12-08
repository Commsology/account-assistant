import { describe, expect, it } from 'vitest';
import { ELIGIBLE_ACTIONS, OPTION_RULES_FOR, MIN_DAYS, MIN_USES, actionKeyOf, ladder, refusalFor } from '../changes/autonomy.js';
import type { RecordEvent } from '../store/types.js';

const ME = 'IBMid-a';
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 9, 1, 9, 0, 0);
const at = (ms: number): string => new Date(ms).toISOString();

type CardOpts = { decision?: string; ok?: boolean[]; readback?: string[] | null; apply?: boolean };

/** The records one card leaves: proposal, decision, and for an approval the apply and read-back. */
function card(id: string, lines: string[], ms: number, o: CardOpts = {}): RecordEvent[] {
  const base = { iam_id: ME, model: 'bob' as const, conversation_id: 'c', model_version: 'v' };
  const decision = o.decision ?? 'approve';
  const out: RecordEvent[] = [
    { ...base, time: at(ms), type: 'proposal', detail: { card_id: id, lines, preview: 'p' } },
    { ...base, time: at(ms + 1000), type: 'decision', detail: { card_id: id, decision, lines } },
  ];
  if (decision !== 'approve') return out;
  if (o.apply !== false) {
    const ok = o.ok ?? lines.map(() => true);
    out.push({ ...base, time: at(ms + 2000), type: 'apply', detail: { card_id: id, results: lines.map((line, i) => ({ line, ok: ok[i] })) } });
  }
  const rb = o.readback === undefined ? lines.map(() => 'shown') : o.readback;
  if (rb) out.push({ ...base, time: at(ms + 3000), type: 'readback', detail: { card_id: id, results: rb.map((status, i) => ({ line: lines[i] ?? lines[0], status })) } });
  return out;
}

/** `count` good single-line cards for one line, spread evenly over `days` days from `start`. */
function goodRun(line: string, count: number, days: number, start = T0, prefix = 'g'): RecordEvent[] {
  const step = count > 1 ? (days * DAY) / (count - 1) : 0;
  return Array.from({ length: count }, (_, i) => card(`${prefix}-${i}`, [line], start + Math.round(i * step))).flat();
}

const autonomy = (action: string, from: number, to: number, ms: number, reason = 'r'): RecordEvent => ({
  time: at(ms), iam_id: ME, type: 'autonomy', model: 'app', conversation_id: 'unknown', model_version: 'unknown',
  detail: { action, kind: to > from ? 'promote' : 'demote', from_level: from, to_level: to, reason, evidence: [], confirmed_by: ME },
});

const STOP = 'ibmcloud is instance-stop i-1';
const statusOf = (records: RecordEvent[], action: string, truncated = false) => {
  const s = ladder(records, { truncated }).actions.find((a) => a.action === action);
  if (!s) throw new Error(`no row for ${action}`);
  return s;
};

describe('action key', () => {
  it('is the plugin and verb of one ibmcloud line, with plugin aliases normalised', () => {
    expect(actionKeyOf('ibmcloud is instance-stop i-1')).toBe('is instance-stop');
    expect(actionKeyOf('ibmcloud vpc-infrastructure instance-stop i-1 --force')).toBe('is instance-stop');
    expect(actionKeyOf('ibmcloud resource tag-attach --tag-names a --resource-id crn:x')).toBe('resource tag-attach');
    expect(actionKeyOf('ibmcloud oc worker-pool resize --cluster c --worker-pool p --size-per-zone 3')).toBe('ks worker-pool-resize');
    expect(actionKeyOf('ibmcloud ks worker-pool resize --cluster c --worker-pool p --size-per-zone 3')).toBe('ks worker-pool-resize');
  });

  it('is null for anything that is not one plain ibmcloud line', () => {
    for (const line of ['oc scale deploy/x --replicas 2', 'kubectl delete pod p', 'ibmcloud', 'ibmcloud is', 'ibmcloud -q is instance-stop i', 'ibmcloud is instance-stop i | cat', 'ibmcloud is instance-stop i > out', "ibmcloud is 'instance stop' i", 'ibmcloud is instance-stop "unclosed']) {
      expect(actionKeyOf(line), line).toBeNull();
    }
  });
});

describe('options on the five actions that can leave level 1 (review of PR 258)', () => {
  it('a tag line that is not a plain user tag on one resource id has no action key', () => {
    for (const line of [
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --tag-type access',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --tag-type service --account-id a',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --tag-type=access',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc -tag-type=access',
      'ibmcloud resource tag-detach --tag-names project:x --resource-id crn:v1:abc --tag-type access',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --replace',
      'ibmcloud resource tag-attach --tag-names project:x --resources-query q',
      'ibmcloud resource tag-attach --tag-names project:x --resource-name n',
      'ibmcloud resource tag-detach --tag-names * --resource-id crn:v1:abc',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --bogus',
      'ibmcloud resource tag-attach --tag-names project:x',
      'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc extra',
    ]) expect(actionKeyOf(line), line).toBeNull();
  });

  it('a plain user tag, or a tag-type of user, keeps its key', () => {
    expect(actionKeyOf('ibmcloud resource tag-attach --tag-names a,b:c --resource-id crn:v1:abc')).toBe('resource tag-attach');
    expect(actionKeyOf('ibmcloud resource tag-attach --tag-names a --resource-id=crn:v1:abc --tag-type user -q')).toBe('resource tag-attach');
    expect(actionKeyOf('ibmcloud resource tag-detach --tag-names a --resource-id crn:v1:abc --tag-type=user')).toBe('resource tag-detach');
  });

  it('an instance line takes one instance and only the options its help lists', () => {
    expect(actionKeyOf('ibmcloud is instance-stop i-1 --force --no-wait --output json -q')).toBe('is instance-stop');
    expect(actionKeyOf('ibmcloud is instance-reboot i-1 -f')).toBe('is instance-reboot');
    expect(actionKeyOf('ibmcloud is instance-start i-1 --output JSON')).toBe('is instance-start');
    for (const line of ['ibmcloud is instance-stop', 'ibmcloud is instance-stop i-1 i-2', 'ibmcloud is instance-stop i-1 --vpc v', 'ibmcloud is instance-start i-1 --force', 'ibmcloud is instance-stop i-1 --output yaml', 'ibmcloud is instance-stop i-1 --output', 'ibmcloud is instance-stop i-1 --']) {
      expect(actionKeyOf(line), line).toBeNull();
    }
  });

  it('an access tag card is not a use and does not make tag attach promotable', () => {
    const access = 'ibmcloud resource tag-attach --tag-names project:x --resource-id crn:v1:abc --tag-type access';
    const s = statusOf(goodRun(access, 25, 20), 'resource tag-attach');
    expect(s).toMatchObject({ uses: 0, eligible_for_next: false });
  });

  it('every action that can leave level 1 has its option rules', () => {
    expect([...OPTION_RULES_FOR].sort()).toEqual([...ELIGIBLE_ACTIONS].sort());
  });
});

describe('strict reading of a card for the ladder (review of PR 258)', () => {
  it('an apply record with an empty result list is not a good use, and blocks', () => {
    const empty: RecordEvent[] = card('e', [STOP], T0 + DAY).map((r) => (r.type === 'apply' ? { ...r, detail: { ...r.detail, results: [] } } : r));
    const s = statusOf([...goodRun(STOP, 20, 14), ...empty], 'is instance-stop');
    expect(s.uses).toBe(20);
    expect(s.eligible_for_next).toBe(false);
  });

  it('a read-back of not_found is not read back for these actions', () => {
    const s = statusOf([...goodRun(STOP, 20, 14), ...card('nf', [STOP], T0 + DAY, { readback: ['not_found'] })], 'is instance-stop');
    expect(s.uses).toBe(20);
    expect(s.eligible_for_next).toBe(false);
  });

  it('a read-back whose result count does not match the lines is not read back', () => {
    const two: RecordEvent[] = card('two', [STOP], T0 + DAY, { readback: ['shown', 'shown'] });
    const s = statusOf([...goodRun(STOP, 20, 14), ...two], 'is instance-stop');
    expect(s.eligible_for_next).toBe(false);
  });

  it('an empty apply list after a move up moves the action down', () => {
    const empty: RecordEvent[] = card('e', [STOP], T0 + DAY).map((r) => (r.type === 'apply' ? { ...r, detail: { ...r.detail, results: [] } } : r));
    expect(ladder([autonomy('is instance-stop', 1, 2, T0), ...empty], { truncated: false }).demotions).toHaveLength(1);
  });
});

describe('which actions can ever leave level 1', () => {
  it('is exactly the actions with a read-back that are not in the never class', () => {
    expect([...ELIGIBLE_ACTIONS].sort()).toEqual(['is instance-reboot', 'is instance-start', 'is instance-stop', 'resource tag-attach', 'resource tag-detach']);
    for (const a of ELIGIBLE_ACTIONS) expect(refusalFor(a)).toBeNull();
  });

  it('refuses read-back actions that delete, release, reserve, create or resize as never eligible', () => {
    for (const a of ['is vpc-create', 'is vpc-delete', 'is subnet-delete', 'is floating-ip-release', 'is floating-ip-reserve', 'ks worker-pool-resize', 'is volume-create']) {
      expect(refusalFor(a), a).toMatch(/never leaves level 1/);
    }
  });

  it('refuses IAM, account, keys, Key Protect, HPCS, Secrets Manager and short delete aliases as never eligible', () => {
    for (const a of ['iam user-policy-update', 'account user-invite', 'kp key-rotate', 'key-protect key-rotate', 'hpcs crypto-unit', 'sm secret-update', 'secrets-manager secret-update', 'is key-update', 'is vold', 'is instance-provision', 'is instance-order', 'is instance-add', 'ks worker-pool-scale', 'is instance-remove', 'is instance-detach-destroy']) {
      expect(refusalFor(a), a).toMatch(/never leaves level 1/);
    }
  });

  it('refuses any other action as having no read-back', () => {
    expect(refusalFor('is instance-update')).toMatch(/no read-back/);
    expect(refusalFor('resource group-rename')).toMatch(/no read-back/);
  });

  it('keeps the thresholds at 20 uses over 14 days', () => {
    expect([MIN_USES, MIN_DAYS]).toEqual([20, 14]);
  });
});

describe('eligibility from the records', () => {
  it('with no recorded run, an action is at level 1 and not eligible', () => {
    const s = statusOf([], 'is instance-stop');
    expect(s).toMatchObject({ level: 1, eligible_for_next: false, uses: 0 });
    expect(s.proposal).toBeNull();
  });

  it('with 20 good runs over 14 days, the next level is offered with a plain proposal', () => {
    const s = statusOf(goodRun(STOP, 20, 14), 'is instance-stop');
    expect(s).toMatchObject({ level: 1, eligible_for_next: true, next_level: 2, uses: 20, missing: [] });
    expect(s.evidence).toHaveLength(20);
    expect(s.proposal).toMatch(/level 2/);
  });

  it('19 runs, or 13 days, is not enough', () => {
    expect(statusOf(goodRun(STOP, 19, 14), 'is instance-stop').eligible_for_next).toBe(false);
    expect(statusOf(goodRun(STOP, 19, 14), 'is instance-stop').missing.join(' ')).toMatch(/1 more approved use/);
    expect(statusOf(goodRun(STOP, 20, 13), 'is instance-stop').eligible_for_next).toBe(false);
    expect(statusOf(goodRun(STOP, 20, 13), 'is instance-stop').missing.join(' ')).toMatch(/14 days/);
  });

  it('a single declined card blocks', () => {
    const s = statusOf([...goodRun(STOP, 20, 14), ...card('d', [STOP], T0 + 5 * DAY, { decision: 'decline' })], 'is instance-stop');
    expect(s.eligible_for_next).toBe(false);
    expect(s.missing.join(' ')).toMatch(/declined/);
  });

  it('a refused card, or a decision the app does not know, also blocks', () => {
    for (const decision of ['refused', 'maybe']) {
      expect(statusOf([...goodRun(STOP, 20, 14), ...card('d', [STOP], T0 + 5 * DAY, { decision })], 'is instance-stop').eligible_for_next).toBe(false);
    }
  });

  it('a failed, partly worked, unknown or unverified card blocks', () => {
    const cases: [string, RecordEvent[]][] = [
      ['failed', card('x', [STOP], T0 + DAY, { ok: [false], readback: null })],
      ['unknown', card('x', [STOP], T0 + DAY, { apply: false, readback: null })],
      ['not read back', card('x', [STOP], T0 + DAY, { readback: ['unchanged'] })],
      ['not read back', card('x', [STOP], T0 + DAY, { readback: null })],
    ];
    for (const [why, extra] of cases) {
      const s = statusOf([...goodRun(STOP, 20, 14), ...extra], 'is instance-stop');
      expect(s.eligible_for_next, why).toBe(false);
    }
  });

  it('a multi-line card does not count as a use, but a bad one still blocks', () => {
    const multi = (id: string, ms: number, o: CardOpts = {}) => card(id, [STOP, 'ibmcloud is instance-stop i-2'], ms, o);
    const nineteen = [...goodRun(STOP, 19, 14), ...multi('m', T0 + DAY)];
    expect(statusOf(nineteen, 'is instance-stop').uses).toBe(19);
    const bad = [...goodRun(STOP, 20, 14), ...multi('m', T0 + DAY, { ok: [true, false] })];
    expect(statusOf(bad, 'is instance-stop').eligible_for_next).toBe(false);
  });

  it('deletes, IAM, keys, Secrets Manager and billable creates are never eligible, even with 20 good runs', () => {
    for (const line of ['ibmcloud is vpc-delete v-1', 'ibmcloud is vpc-create v1', 'ibmcloud is floating-ip-reserve f --zone z', 'ibmcloud iam user-policy-update u p', 'ibmcloud kp key-rotate k', 'ibmcloud secrets-manager secret-update --id s', 'ibmcloud oc worker-pool resize --cluster c --worker-pool p --size-per-zone 3']) {
      const action = actionKeyOf(line)!;
      const s = statusOf(goodRun(line, 25, 20), action);
      expect(s, line).toMatchObject({ level: 1, eligible_for_next: false, uses: 25 });
      expect(s.missing.join(' '), line).toMatch(/never leaves level 1/);
    }
  });

  it('a list cut short by the read limit is never enough to offer a move', () => {
    const s = statusOf(goodRun(STOP, 20, 14), 'is instance-stop', true);
    expect(s.eligible_for_next).toBe(false);
    expect(s.missing.join(' ')).toMatch(/too many records/);
  });

  it('only counts cards after the last move, so each step needs its own run', () => {
    const promoted = autonomy('is instance-stop', 1, 2, T0 + 15 * DAY);
    const s = statusOf([...goodRun(STOP, 20, 14), promoted], 'is instance-stop');
    expect(s).toMatchObject({ level: 2, eligible_for_next: false, uses: 0 });
    const later = statusOf([...goodRun(STOP, 20, 14), promoted, ...goodRun(STOP, 20, 14, T0 + 16 * DAY, 'h')], 'is instance-stop');
    expect(later).toMatchObject({ level: 2, eligible_for_next: true, next_level: 3 });
  });

  it('level 3 is the top: nothing more is offered', () => {
    const records = [autonomy('is instance-stop', 1, 2, T0 - 40 * DAY), autonomy('is instance-stop', 2, 3, T0 - DAY), ...goodRun(STOP, 20, 14)];
    expect(statusOf(records, 'is instance-stop')).toMatchObject({ level: 3, eligible_for_next: false });
  });

  it('a never-eligible action reads as level 1 whatever the records say', () => {
    expect(statusOf([autonomy('is vpc-delete', 1, 2, T0)], 'is vpc-delete').level).toBe(1);
    expect(statusOf([autonomy('is instance-update', 1, 2, T0)], 'is instance-update').level).toBe(1);
  });

  it('an autonomy record with a level outside 1 to 3 reads as level 1', () => {
    expect(statusOf([autonomy('is instance-stop', 1, 7, T0)], 'is instance-stop').level).toBe(1);
  });

  it('lists every allowlisted action even with no records', () => {
    expect(ladder([], { truncated: false }).actions.map((a) => a.action).sort()).toEqual([...ELIGIBLE_ACTIONS].sort());
  });
});

describe('demotion', () => {
  it('one failed read-back after a move to level 2 moves it back to level 1, with the card as evidence', () => {
    const records = [autonomy('is instance-stop', 1, 2, T0), ...card('bad', [STOP], T0 + DAY, { readback: ['unchanged'] })];
    const out = ladder(records, { truncated: false });
    expect(out.actions.find((a) => a.action === 'is instance-stop')!.level).toBe(1);
    expect(out.demotions).toEqual([{ action: 'is instance-stop', from_level: 2, to_level: 1, reason: expect.stringMatching(/read back/), evidence: ['bad'] }]);
  });

  it('a failed or partly worked apply also moves it down one level only', () => {
    const records = [autonomy('is instance-stop', 1, 2, T0 - 30 * DAY), autonomy('is instance-stop', 2, 3, T0), ...card('bad', [STOP], T0 + DAY, { ok: [false], readback: ['shown'] })];
    const out = ladder(records, { truncated: false });
    expect(out.demotions).toEqual([expect.objectContaining({ from_level: 3, to_level: 2, evidence: ['bad'] })]);
  });

  it('a bad card before the last move does not demote again', () => {
    const records = [autonomy('is instance-stop', 1, 2, T0 - 30 * DAY), ...card('bad', [STOP], T0, { readback: ['unchanged'] }), autonomy('is instance-stop', 2, 1, T0 + DAY)];
    const out = ladder(records, { truncated: false });
    expect(out.demotions).toEqual([]);
    expect(out.actions.find((a) => a.action === 'is instance-stop')!.level).toBe(1);
  });

  it('nothing to demote at level 1', () => {
    expect(ladder(card('bad', [STOP], T0, { readback: ['unchanged'] }), { truncated: false }).demotions).toEqual([]);
  });
});
