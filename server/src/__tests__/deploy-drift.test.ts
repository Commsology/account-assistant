import { describe, expect, it } from 'vitest';
import { diffAsBuilt } from '../deploy/drift.js';
import type { AsBuilt } from '../deploy/types.js';

type R = AsBuilt['resources'][number];
const res = (n: string, over: Partial<R> = {}): R => ({ type: 'vpc', name: n, id: `crn:${n}`, crn: `crn:${n}`, region: 'eu-de', resource_group: 'rg', tags: [], ...over });
const ab = (resources: R[], placement?: AsBuilt['placement']): AsBuilt => ({ written: 'w', resources, missing_from_plan: [], not_in_plan: [], access: [], day2: [], ...(placement ? { placement } : {}) });

describe('diffAsBuilt', () => {
  it('a resource only in next is added', () => {
    expect(diffAsBuilt(ab([res('a')]), ab([res('a'), res('b')]))).toEqual([{ kind: 'added', type: 'vpc', name: 'b', crn: 'crn:b' }]);
  });
  it('a resource only in first is removed', () => {
    expect(diffAsBuilt(ab([res('a'), res('b')]), ab([res('a')]))).toEqual([{ kind: 'removed', type: 'vpc', name: 'b', crn: 'crn:b' }]);
  });
  it('a renamed resource is changed with the exact name detail', () => {
    expect(diffAsBuilt(ab([res('a')]), ab([res('a', { name: 'z' })]))).toEqual([{ kind: 'changed', type: 'vpc', name: 'z', crn: 'crn:a', detail: 'name was "a", now "z"' }]);
  });
  it('a tag added and a tag removed give two entries with exact details', () => {
    const d = diffAsBuilt(ab([res('a', { tags: ['x', 'y'] })]), ab([res('a', { tags: ['y', 'w'] })]));
    expect(d.map((c) => c.detail)).toEqual(['tag added: w', 'tag removed: x']);
    expect(d.every((c) => c.kind === 'changed')).toBe(true);
  });
  it('a zone move is reported when both versions read placement', () => {
    const p = { read: true, failed: [] };
    const d = diffAsBuilt(ab([res('a', { placement: { zone: 'eu-de-1', vpc: { id: '1', name: 'v1' }, subnet: { id: 's1', name: 'sn1' } } })], p), ab([res('a', { placement: { zone: 'eu-de-2', vpc: { id: '2', name: 'v2' }, subnet: { id: 's2', name: 'sn2' } } })], p));
    expect(d.map((c) => c.detail)).toEqual(['zone was eu-de-1, now eu-de-2', 'VPC was v1, now v2', 'subnet was sn1, now sn2']);
  });
  it("no placement entry when either version's placement.read is false", () => {
    const a = res('a', { placement: { zone: 'eu-de-1' } });
    const b = res('a', { placement: { zone: 'eu-de-2' } });
    expect(diffAsBuilt(ab([a], { read: false, failed: ['subnets'] }), ab([b], { read: true, failed: [] }))).toEqual([]);
    expect(diffAsBuilt(ab([a], { read: true, failed: [] }), ab([b]))).toEqual([]);
  });
  it('identical records give []', () => {
    expect(diffAsBuilt(ab([res('a', { tags: ['t'] })]), ab([res('a', { tags: ['t'] })]))).toEqual([]);
  });
  it('order is added, removed, changed', () => {
    const d = diffAsBuilt(ab([res('c'), res('m')]), ab([res('m', { name: 'n' }), res('a')]));
    expect(d.map((c) => c.kind)).toEqual(['added', 'removed', 'changed']);
  });
  it('a version 1 resource that Projects still lists is changed, never removed', () => {
    const next = { ...ab([]), missing_from_plan: ['crn:a'] };
    expect(diffAsBuilt(ab([res('a')]), next)).toEqual([{ kind: 'changed', type: 'vpc', name: 'a', crn: 'crn:a', detail: 'not found by the tag search; IBM Cloud Projects still lists it' }]);
  });
  it('a duplicate CRN gives one row', () => {
    expect(diffAsBuilt(ab([]), ab([res('a'), res('a')]))).toHaveLength(1);
    expect(diffAsBuilt(ab([res('a'), res('a')]), ab([res('a'), res('a')]))).toEqual([]);
  });
});
