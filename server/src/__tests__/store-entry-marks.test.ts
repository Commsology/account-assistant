import { describe, expect, it } from 'vitest';
import { createMemoryStore } from '../store/memory.js';
import { createCosStore } from '../store/cos.js';
import type { Store } from '../store/types.js';

const A = { entry_id: 'e-1', date: '2026-11-01', deployment_id: 'd-A' };
const B = { entry_id: 'e-1', date: '2026-11-02', deployment_id: 'd-B' };

function cos(): { store: Store; puts: string[] } {
  const files = new Map<string, string>();
  const puts: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const m = init.method ?? 'GET';
    const key = new URL(url).pathname.replace('/recs/', '');
    if (m === 'PUT') { puts.push(key); files.set(key, init.body as string); return new Response('', { status: 200 }); }
    if (url.includes('list-type=2')) {
      const prefix = new URLSearchParams(url.split('?')[1]).get('prefix') ?? '';
      const keys = [...files.keys()].filter((k) => k.startsWith(prefix));
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`, { status: 200 });
    }
    const body = files.get(key);
    return body === undefined ? new Response('', { status: 404 }) : new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { store: createCosStore({ endpoint: 'https://s3.example', bucket: 'recs', credential: async () => 't', fetchFn }), puts };
}

describe.each([
  ['memory', () => ({ store: createMemoryStore(), puts: [] as string[] })],
  ['cos', cos],
])('%s store entry marks', (_n, make) => {
  it('listEntryMarks is empty at first', async () => {
    expect(await make().store.listEntryMarks()).toEqual([]);
  });
  it('putEntryMark keeps the first mark', async () => {
    const { store } = make();
    await store.putEntryMark(A);
    await store.putEntryMark(B);
    expect(await store.listEntryMarks()).toEqual([A]);
  });
});

describe('cos entry marks layout', () => {
  it('writes at entry-marks/<entry>.json once, and refuses unsafe ids', async () => {
    const { store, puts } = cos();
    await store.putEntryMark(A);
    await store.putEntryMark(B);
    expect(puts).toEqual(['entry-marks/e-1.json']);
    await expect(store.putEntryMark({ ...A, entry_id: '../x' })).rejects.toThrow();
  });
});
