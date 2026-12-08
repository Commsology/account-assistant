import { vi } from 'vitest';
import type { ServiceClient } from '../local/service.js';

/** A shared-service client that answers from memory and makes no network call. */
export function stubService(over: Partial<ServiceClient> = {}): ServiceClient {
  return {
    token: vi.fn(async () => 'fake-service-token'),
    appendRecord: vi.fn(async () => undefined),
    listRecords: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ result: { content: '{}', isError: false } as never, events: [] })),
    approve: vi.fn(async () => ({})),
    deployment: vi.fn(async () => undefined),
    forward: vi.fn(async (_req, res) => void res.json({ records: [] })),
    status: vi.fn(async () => 'ok' as const),
    ...over,
  };
}
