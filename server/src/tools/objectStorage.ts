import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { AbortedError, ApiError, type ApiCall } from '../ibm/errors.js';
import type { ReadTool, ToolResult } from './types.js';

type Unchecked = ToolResult['unchecked'][number];

const RC = 'https://resource-controller.cloud.ibm.com';
const COS_SERVICE_ID = 'dff97f5c-bc5e-4455-b470-411c3edbe49c';
const COS_ENDPOINT = 'https://s3.us.cloud-object-storage.appdomain.cloud';
/** Stops a response that keeps claiming "more" from looping for ever. */
const MAX_PAGES = 100;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const xmlParser = new XMLParser({ parseTagValue: false });

function failure(scope: string, e: unknown): Unchecked {
  if (e instanceof ApiError) return { scope, reason: e.status ? String(e.status) : 'no response', call: e.call };
  return { scope, reason: e instanceof Error ? e.message : 'failed' };
}

const withCall = (u: Unchecked, calls: ApiCall[]) => {
  if (u.call) calls.push(u.call);
  return u;
};

/** The bucket names on one page of ListBuckets. Throws on anything that is not a ListAllMyBucketsResult. */
function parseBuckets(text: string): { names: string[]; next: string | null } {
  const root = xmlParser.parse(text)?.ListAllMyBucketsResult;
  if (!root || typeof root !== 'object') throw new Error('unreadable bucket list');
  const raw = (root.Buckets as { Bucket?: unknown } | '' | undefined) || {};
  const one = (raw as { Bucket?: unknown }).Bucket;
  const list = one === undefined ? [] : Array.isArray(one) ? one : [one];
  const names = list.map((b: Record<string, unknown>) => {
    const name = str(b.Name);
    if (!name) throw new Error('unreadable bucket list');
    return name;
  });
  const truncated = String(root.IsTruncated).toLowerCase() === 'true';
  const marker = str(root.NextMarker) ?? (truncated ? (names.at(-1) ?? null) : null);
  return { names, next: truncated ? marker : null };
}

type RawInstance = { guid: string; name?: string; crn?: string; resource_group_id?: string };

/**
 * count_object_storage_buckets: every Object Storage instance in the account with its bucket count, and the total,
 * all added up in code. The model quotes the numbers and never adds them itself.
 */
export function objectStorageBucketsTool(): ReadTool {
  return {
    name: 'count_object_storage_buckets',
    description:
      "List every Object Storage instance in the account with its bucket count, and the total number of buckets. The app counts: quote total_buckets and each instance's bucket_count, and never add counts yourself. An instance that could not be read has bucket_count null and is listed under unchecked; total_buckets excludes unchecked instances, so say so when any are unchecked. For bucket names, use run_command with ibmcloud cos buckets.",
    input: z.object({}),
    async run(ctx) {
      const calls: ApiCall[] = [];
      let instances: RawInstance[];
      try {
        const r = await ctx.client.getAll<RawInstance>(`${RC}/v2/resource_instances?resource_id=${COS_SERVICE_ID}`, 'resources', ctx.signal);
        instances = r.items;
        calls.push(...r.calls);
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        return { data: { instances: [] }, unchecked: [withCall(failure('object storage instances', e), calls)], calls };
      }
      const settled = await Promise.all(
        instances.map(async (inst) => {
          const myCalls: ApiCall[] = [];
          try {
            let count = 0;
            let marker: string | null = null;
            for (let page = 0; ; page++) {
              if (page >= MAX_PAGES) throw new Error('too many pages');
              const url: string = `${COS_ENDPOINT}/?extended${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`;
              const { data, call } = await ctx.client.getText(url, { 'ibm-service-instance-id': inst.guid }, ctx.signal);
              myCalls.push(call);
              const p = parseBuckets(data);
              count += p.names.length;
              if (!p.next) break;
              if (p.next === marker) throw new Error('bucket list did not advance');
              marker = p.next;
            }
            return { inst, count, myCalls };
          } catch (e) {
            return { inst, err: e, myCalls };
          }
        }),
      );
      for (const s of settled) if ('err' in s && s.err instanceof AbortedError) throw s.err;
      const out: { name: string | null; guid: string; crn: string | null; resource_group: string | null; bucket_count: number | null }[] = [];
      let total = 0;
      const unchecked: Unchecked[] = [];
      for (const s of settled) {
        calls.push(...s.myCalls);
        const base = { name: str(s.inst.name), guid: s.inst.guid, crn: str(s.inst.crn), resource_group: str(s.inst.resource_group_id) };
        if ('err' in s) {
          unchecked.push(withCall(failure(`object storage instance ${s.inst.guid}`, s.err), calls));
          out.push({ ...base, bucket_count: null });
        } else {
          total += s.count;
          out.push({ ...base, bucket_count: s.count });
        }
      }
      return { data: { total_buckets: total, instance_count: out.length, instances: out }, count: total, unchecked, calls };
    },
  };
}
