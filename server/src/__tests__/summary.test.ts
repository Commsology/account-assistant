import { describe, expect, it } from 'vitest';
import { summarise } from '../audit/summary.js';
import type { AuditResult, InventoryRow } from '../audit/types.js';

const row = (o: Partial<InventoryRow> = {}): InventoryRow => ({
  account: 'acc1', type: 'vsi', service: 'is', name: 'n', resource_group: 'default',
  region: 'us-south', created_by: 'a', owner: '', project: '', flags: '', created_at: '',
  crn: 'crn:1', iam_id: '', tags: ['t'], created_by_source: 'resource-controller', ...o,
});
const audit = (o: Partial<AuditResult> = {}): AuditResult => ({
  account_id: 'acc1', generated_at: '2026-10-29T00:00:00Z', inventory: [], relationships: [],
  dangling: [], unchecked: [], ...o,
});

describe('summarise', () => {
  it('tiles are computed from the data with a source each', () => {
    const a = audit({
      inventory: [
        row({ type: 'vpc' }), row({ type: 'vpc', region: 'eu-de' }),
        row({ type: 'k8-cluster', service: 'containers-kubernetes', region: 'global' }), row({}),
      ],
      dangling: [
        { src: 'a', rel: 'r', dst: 'b', verdict: 'DELETED', why: '' },
        { src: 'a', rel: 'r', dst: 'c', verdict: 'unverified', why: '' },
      ],
      unchecked: [{ scope: 'x', reason: 'y' }],
    });
    const s = summarise(a, { floatingIps: 2, volumes: 3 });
    expect(s.tiles.map((t) => t.label)).toEqual([
      'Resources', 'VPCs', 'Clusters', 'Unused items', 'Untagged share',
    ]);
    expect(s.tiles.map((t) => t.value)).toEqual([4, 2, 1, 5, '0%']);
    for (const t of s.tiles) expect(t.source.length).toBeGreaterThan(0);
    expect(s.tiles[3].source).toMatch(/floating/i);
    expect(s.tiles[3].source).toMatch(/volumes/i);
    expect(s.headline).toBe(
      '4 resources in acc1, across 2 regions. 1 references point at deleted resources.',
    );
    expect(s.unchecked).toEqual(a.unchecked);
  });

  it('omits the deleted sentence when there are none', () => {
    const s = summarise(audit({ inventory: [row()] }), { floatingIps: 0, volumes: 0 });
    expect(s.headline).toBe('1 resources in acc1, across 1 region.');
  });

  it('untagged share rounds to a whole percent', () => {
    const a = audit({ inventory: [row({ tags: [] }), row(), row()] });
    expect(summarise(a, { floatingIps: 0, volumes: 0 }).tiles[4].value).toBe('33%');
    expect(summarise(audit(), { floatingIps: 0, volumes: 0 }).tiles[4].value).toBe('0%');
  });

  it('unused items says "not checked" when either lookup failed', () => {
    const s = summarise(audit(), { floatingIps: null, volumes: 3 });
    expect(s.tiles[3].value).toBe('not checked');
  });

  it('counts Kubernetes and OpenShift clusters once each, by the real audit types', () => {
    const a = audit({
      inventory: [
        row({ type: 'k8-cluster', service: 'containers-kubernetes', crn: 'c1' }),
        row({ type: 'k8-cluster', service: 'containers-kubernetes', crn: 'c2' }),
        row({ type: 'cluster', service: 'containers-kubernetes', crn: 'c3' }),
        row({ type: 'resource-instance', service: 'containers-kubernetes', crn: 'c4' }),
        row({ type: 'k8-cluster', service: 'containers-kubernetes', crn: 'c1' }),
        row({ type: 'vsi', service: 'is', crn: 'v1' }),
      ],
    });
    const t = summarise(a, { floatingIps: 0, volumes: 0 }).tiles[2];
    expect(t.label).toBe('Clusters');
    expect(t.value).toBe(3);
    expect(t.source).toMatch(/k8-cluster/);
  });

  it('maps zones to regions and counts Classic data centres separately', () => {
    const a = audit({
      inventory: [
        row({ region: 'eu-de-1' }), row({ region: 'eu-de-2' }), row({ region: 'eu-de' }),
        row({ region: 'us-south-3' }), row({ region: 'jp-tok' }), row({ region: 'global' }),
        row({ region: 'dal10' }), row({ region: 'dal10' }), row({ region: 'lon06' }),
      ],
    });
    expect(summarise(a, { floatingIps: 0, volumes: 0 }).headline).toBe(
      '9 resources in acc1, across 3 regions and 2 Classic data centres.',
    );
  });

  it('omits the data centre clause when there are none, and uses the singular for one', () => {
    const none = audit({ inventory: [row({ region: 'eu-gb-2' }), row({ region: 'global' })] });
    expect(summarise(none, { floatingIps: 0, volumes: 0 }).headline).toBe(
      '2 resources in acc1, across 1 region.',
    );
    const one = audit({ inventory: [row({ region: 'eu-gb' }), row({ region: 'eu-de' }), row({ region: 'tor01' })] });
    expect(summarise(one, { floatingIps: 0, volumes: 0 }).headline).toBe(
      '3 resources in acc1, across 2 regions and 1 Classic data centre.',
    );
  });

  it('ignores empty and missing regions', () => {
    const a = audit({
      inventory: [row({ region: '' }), row({ region: undefined as unknown as string }), row({ region: 'eu-de' })],
    });
    expect(summarise(a, { floatingIps: 0, volumes: 0 }).headline).toBe(
      '3 resources in acc1, across 1 region.',
    );
  });

  it('counts a cluster row with no CRN once, by type, region and name', () => {
    const a = audit({
      inventory: [
        row({ type: 'k8-cluster', crn: '', name: 'one' }),
        row({ type: 'k8-cluster', crn: '', name: 'two' }),
        row({ type: 'k8-cluster', crn: undefined as unknown as string, name: 'two' }),
        row({ type: 'k8-cluster', crn: '', name: 'one' }),
        row({ type: 'k8-cluster', crn: '', name: 'three' }),
      ],
    });
    expect(summarise(a, { floatingIps: 0, volumes: 0 }).tiles[2].value).toBe(3);
  });

  it('does not count geographies or hyphen-less values as regions', () => {
    const a = audit({
      inventory: [row({ region: 'us' }), row({ region: 'eu' }), row({ region: 'ap' }),
        row({ region: 'something' }), row({ region: 'dal10' }), row({ region: 'eu-de-2' })],
    });
    expect(summarise(a, { floatingIps: 0, volumes: 0 }).headline).toBe(
      '6 resources in acc1, across 1 region and 1 Classic data centre.',
    );
  });

  it('every tile is checked when nothing is unchecked', () => {
    const s = summarise(audit({ inventory: [row({ type: 'vpc' })] }), { floatingIps: 0, volumes: 0 });
    for (const t of s.tiles) {
      expect(t.status).toBe('checked');
      expect(t.notChecked).toBe(0);
    }
  });

  it('Global Search failed: Resources, VPCs, Clusters and Untagged share are not checked, never 0', () => {
    const a = audit({
      inventory: [row({ type: 'resource-instance' })],
      unchecked: [{ scope: 'global search', reason: 'HTTP Error 503' }],
    });
    const s = summarise(a, { floatingIps: 1, volumes: 1 });
    const by = Object.fromEntries(s.tiles.map((t) => [t.label, t]));
    for (const label of ['Resources', 'VPCs', 'Clusters', 'Untagged share']) {
      expect(by[label].value).toBe('not checked');
      expect(by[label].status).toBe('not checked');
      expect(by[label].notChecked).toBe(1);
    }
    expect(by['Unused items'].value).toBe(2);
    expect(by['Unused items'].status).toBe('checked');
    expect(s.headline).toMatch(/^At least 1 resources/);
  });

  it('a resource controller listing failure makes the inventory tiles not checked', () => {
    const a = audit({ unchecked: [{ scope: 'resource controller', reason: 'timed out' }] });
    const s = summarise(a, { floatingIps: 0, volumes: 0 });
    expect(s.tiles.filter((t) => t.status === 'not checked').map((t) => t.label)).toEqual([
      'Resources', 'VPCs', 'Clusters', 'Untagged share',
    ]);
  });

  it('a per-resource creator read failure does not touch any tile', () => {
    const a = audit({ unchecked: [{ scope: 'resource controller: crn:1', reason: 'HTTP 500' }] });
    const s = summarise(a, { floatingIps: 0, volumes: 0 });
    for (const t of s.tiles) expect(t.status).toBe('checked');
  });

  it('a Classic source failure makes Resources and Untagged share not checked', () => {
    const a = audit({ unchecked: [{ scope: 'classic: getHardware', reason: 'HTTP 500' }] });
    const by = Object.fromEntries(summarise(a, { floatingIps: 0, volumes: 0 }).tiles.map((t) => [t.label, t]));
    expect(by.Resources.status).toBe('not checked');
    expect(by['Untagged share'].status).toBe('not checked');
    expect(by.VPCs.status).toBe('checked');
  });

  it('failed tag reads make Untagged share not checked, counting each failed scope', () => {
    const a = audit({
      inventory: [row({ tags: [], crn: 'a' }), row({ tags: [], crn: 'b' }), row()],
      unchecked: [
        { scope: 'tags: a', reason: 'HTTP Error 400' },
        { scope: 'tags: b', reason: 'HTTP Error 400' },
      ],
    });
    const t = summarise(a, { floatingIps: 0, volumes: 0 }).tiles[4];
    expect(t.label).toBe('Untagged share');
    expect(t.value).toBe('not checked');
    expect(t.notChecked).toBe(2);
  });

  it('floating IP and volume failures make Unused items not checked and join the unchecked list', () => {
    const s = summarise(audit(), {
      floatingIps: null,
      volumes: 0,
      unchecked: [{ scope: 'floating IPs: region ca-mon', reason: '503' }],
    });
    const t = s.tiles[3];
    expect(t.value).toBe('not checked');
    expect(t.status).toBe('not checked');
    expect(t.notChecked).toBe(1);
    expect(s.unchecked).toEqual([{ scope: 'floating IPs: region ca-mon', reason: '503' }]);
  });
});
