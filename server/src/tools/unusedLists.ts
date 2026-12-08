import { z } from 'zod';
import { AbortedError, ApiError, type ApiCall } from '../ibm/errors.js';
import { VPC_REGIONS, vpcUrl } from '../ibm/regions.js';
import type { IbmClient } from '../ibm/client.js';
import type { ReadTool, ToolResult } from './types.js';

type Unchecked = ToolResult['unchecked'][number];

const region = z
  .enum(VPC_REGIONS as [string, ...string[]])
  .optional()
  .describe('One VPC region. Omit to cover every region.');

const regionsFor = (r: string | undefined): readonly string[] => (r ? [r] : VPC_REGIONS);

function failure(scope: string, e: unknown): Unchecked {
  if (e instanceof ApiError) {
    return { scope, reason: e.status ? String(e.status) : 'no response', call: e.call };
  }
  return { scope, reason: e instanceof Error ? e.message : 'failed' };
}

/**
 * Run `fn` for each region in parallel. A region that throws becomes an `unchecked`
 * entry and contributes no items. It never fails the whole call.
 */
async function fanOut<T>(
  regions: readonly string[],
  fn: (region: string) => Promise<{ items: T[]; calls: ApiCall[] }>,
): Promise<{ items: T[]; calls: ApiCall[]; unchecked: Unchecked[] }> {
  const settled = await Promise.all(
    regions.map(async (r) => {
      try {
        return { r, ok: await fn(r) };
      } catch (e) {
        return { r, err: e };
      }
    }),
  );
  // An abort stops the tool; it is not a region that failed.
  for (const s of settled) if ('err' in s && s.err instanceof AbortedError) throw s.err;
  const items: T[] = [];
  const calls: ApiCall[] = [];
  const unchecked: Unchecked[] = [];
  for (const s of settled) {
    if ('ok' in s && s.ok) {
      items.push(...s.ok.items);
      calls.push(...s.ok.calls);
    } else {
      const u = failure(`region ${s.r}`, s.err);
      unchecked.push(u);
      if (u.call) calls.push(u.call);
    }
  }
  return { items, calls, unchecked };
}

/** List one resource type across regions, shaping each item with `shape`. */
async function listAcrossRegions<Raw, Out>(
  client: IbmClient,
  signal: AbortSignal,
  regions: readonly string[],
  path: string,
  key: string,
  shape: (raw: Raw, region: string) => Out | undefined,
): Promise<ToolResult<Out[]>> {
  const r = await fanOut(regions, async (reg) => {
    const { items, calls } = await client.getAll<Raw>(vpcUrl(reg, path), key, signal);
    return {
      items: items.flatMap((x) => {
        const o = shape(x, reg);
        return o === undefined ? [] : [o];
      }),
      calls,
    };
  });
  return { data: r.items, count: r.items.length, unchecked: r.unchecked, calls: r.calls };
}

type Ref = { id: string; name?: string };
const ref = (x: Ref | null | undefined) => (x ? { id: x.id, name: x.name } : null);

const unattachedInput = z.object({
  region,
  unattached_only: z.boolean().optional().describe('Return only resources that are not attached.'),
});

type RawFip = {
  id: string;
  name: string;
  address: string;
  status?: string;
  target?: (Ref & { resource_type?: string }) | null;
};

const listFloatingIps: ReadTool = {
  name: 'list_floating_ips',
  description: 'List floating IPs with their target (null when unattached).',
  input: unattachedInput,
  async run(ctx, raw) {
    const { region: reg, unattached_only } = unattachedInput.parse(raw);
    return listAcrossRegions<RawFip, unknown>(
      ctx.client,
      ctx.signal,
      regionsFor(reg),
      'floating_ips',
      'floating_ips',
      (f, region) => {
        const target = f.target
          ? { ...ref(f.target), resource_type: f.target.resource_type }
          : null;
        if (unattached_only && target !== null) return undefined;
        return { id: f.id, name: f.name, address: f.address, region, target };
      },
    );
  },
};

type RawVolume = {
  id: string;
  name: string;
  capacity: number;
  profile?: { name: string };
  zone?: { name: string };
  status?: string;
  volume_attachments?: unknown[];
};

const listVolumes: ReadTool = {
  name: 'list_volumes',
  description: 'List block storage volumes with their attachment count.',
  input: unattachedInput,
  async run(ctx, raw) {
    const { region: reg, unattached_only } = unattachedInput.parse(raw);
    return listAcrossRegions<RawVolume, unknown>(
      ctx.client,
      ctx.signal,
      regionsFor(reg),
      'volumes',
      'volumes',
      (v, region) => {
        const attachments = v.volume_attachments?.length ?? 0;
        if (unattached_only && attachments !== 0) return undefined;
        return {
          id: v.id,
          name: v.name,
          region,
          zone: v.zone?.name,
          capacity_gb: v.capacity,
          profile: v.profile?.name,
          status: v.status,
          volume_attachments: attachments,
        };
      },
    );
  },
};

/**
 * The two lists the account audit uses to count unattached floating IPs and volumes. They are not offered to the model:
 * the model reads the account through run_command.
 */
export const unusedLists = { floatingIps: listFloatingIps, volumes: listVolumes };
