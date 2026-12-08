import { describe, expect, it } from 'vitest';
import { SEC_ITEMS, adrSchema, coverageProblem, sizingSchema, type Adr, type Design } from '../deploy/design.js';
import { designProblem } from '../tools/deploy.js';

const adr = (n: number, parts: string[], over: Partial<Adr> = {}): Adr => ({
  number: `ADR-${n}`, title: `Decision ${n}`, parts, chosen: 'Option A', why: 'Fits the requirement',
  alternatives: [{ option: 'Option B', reason: 'Costs more' }], trade_off: 'Less flexible', risks: [],
  basis: "the assistant's judgement", status: 'proposed', ...over,
});

const base = (): Design => ({
  intent: 'Host the app', requirements: ['r'], settings_explained: [], operations: [], decisions: ['d'],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n', adr: 'ADR-1' })),
  adrs: [adr(1, ['vpc', 'cluster'])],
  sizing: [{ assumption: 'Worker nodes: 3', part: 'cluster', value: '3', basis: 'assumption, not measured', why: 'Three zones', adr: 'ADR-1' }],
});
const parts = [{ name: 'vpc', role: 'The private network.' }, { name: 'cluster', role: 'Runs the app.' }];

describe('shared design checks', () => {
  it('has 14 items including the new ones', () => {
    expect(SEC_ITEMS).toHaveLength(14);
    expect(SEC_ITEMS).toContain('day-2 operations');
  });
  it('passes the base design', () => {
    expect(coverageProblem(base(), parts, ['cluster'])).toBeUndefined();
    expect(designProblem(base(), parts, ['cluster'])).toBeUndefined();
  });
  it('refuses a part with no role, naming it', () => {
    const p = coverageProblem(base(), [{ name: 'vpc' }, parts[1]], ['cluster']);
    expect(p).toContain('vpc');
    expect(p).toContain('role');
  });
  it('refuses a part covered by no decision, naming it', () => {
    const d = { ...base(), adrs: [adr(1, ['vpc'])] };
    expect(coverageProblem(d, parts, [])).toContain('cluster');
  });
  it('refuses an adr with no alternatives, naming the ADR', () => {
    const d = { ...base(), adrs: [adr(1, ['vpc', 'cluster'], { alternatives: [] })] };
    expect(coverageProblem(d, parts, [])).toContain('ADR-1');
  });
  it('accepts "no alternative considered" with a reason, refuses it without', () => {
    const ok = { ...base(), adrs: [adr(1, ['vpc', 'cluster'], { alternatives: [{ option: 'no alternative considered', reason: 'The package fixes it' }] })] };
    expect(coverageProblem(ok, parts, [])).toBeUndefined();
    const bad = { ...base(), adrs: [adr(1, ['vpc', 'cluster'], { alternatives: [{ option: 'no alternative considered', reason: ' ' }] })] };
    expect(coverageProblem(bad, parts, [])).toContain('ADR-1');
  });
  it('refuses an adr naming a part that does not exist, naming both', () => {
    const d = { ...base(), adrs: [adr(1, ['vpc', 'cluster', 'ghost'])] };
    const p = coverageProblem(d, parts, [])!;
    expect(p).toContain('ADR-1');
    expect(p).toContain('ghost');
  });
  it('refuses a costed part with no sizing row, naming it', () => {
    expect(coverageProblem({ ...base(), sizing: [] }, parts, ['cluster'])).toContain('cluster');
  });
  it('refuses a sizing row that points at an unknown decision', () => {
    const d = base();
    d.sizing![0].adr = 'ADR-9';
    expect(coverageProblem(d, parts, ['cluster'])).toContain('ADR-9');
  });
  it('refuses a sizing row whose decision does not cover its part, naming both', () => {
    const d = { ...base(), adrs: [adr(1, ['vpc']), adr(2, ['cluster'])] };
    const p = coverageProblem(d, parts, ['cluster'])!;
    expect(p).toContain('ADR-1');
    expect(p).toContain('cluster');
    expect(p).toContain('does not cover');
  });
  it('refuses two decisions with the same number', () => {
    const d = { ...base(), adrs: [adr(1, ['vpc']), adr(1, ['cluster'], { title: 'Other' })] };
    const p = coverageProblem(d, parts, [])!;
    expect(p).toContain('two decisions are both ADR-1');
  });
  it('refuses a sizing row whose part does not exist, naming it', () => {
    const d = base();
    d.sizing![0].part = 'ghost';
    expect(coverageProblem(d, parts, [])).toContain('ghost');
  });
  it('refuses a blank chosen, why or basis, and a blank sizing why or basis', () => {
    for (const k of ['chosen', 'why', 'basis'] as const) {
      expect(adrSchema.safeParse({ ...adr(1, ['vpc']), [k]: '  ' }).success, k).toBe(false);
    }
    const row = base().sizing![0];
    expect(sizingSchema.safeParse({ ...row, why: ' ' }).success).toBe(false);
    expect(sizingSchema.safeParse({ ...row, basis: 'a guess' }).success).toBe(false);
  });
  it('lists a missing security item by name', () => {
    const d = base();
    d.security_ops = d.security_ops.filter((o) => o.item !== 'disaster recovery');
    expect(designProblem(d, parts, ['cluster'])).toContain('disaster recovery');
  });
  it('refuses a security item with no adr link, naming the item', () => {
    const d = base();
    delete d.security_ops.find((o) => o.item === 'network security')!.adr;
    expect(coverageProblem(d, parts, ['cluster'])).toContain('network security');
  });
  it('refuses a security item linked to an unknown adr', () => {
    const d = base();
    d.security_ops.find((o) => o.item === 'backups')!.adr = 'ADR-7';
    const p = coverageProblem(d, parts, ['cluster'])!;
    expect(p).toContain('backups');
    expect(p).toContain('ADR-7');
  });
  it('still opens a design stored before this change', () => {
    const old: Design = {
      intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
      security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })),
    };
    expect(designProblem(old)).toBeUndefined();
  });
});
