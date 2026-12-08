import { USER_AGENT } from '../ibm/userAgent.js';

const TIMEOUT_MS = 60_000;
const MAX_PAGES = 20;
const URL_BASE = 'https://api.global-search-tagging.cloud.ibm.com/v3/resources/search';
const FIELDS = ['name', 'type', 'region', 'resource_group_id', 'tags', 'crn', 'family'];

export type Found = { name: string; type: string; region: string; resource_group_id: string; tags: string[]; crn: string; family: string };

/** A search failed. The message never holds a response body or a token. */
export class SearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchError';
  }
}

export type SearchClient = {
  /** Every resource in the account carrying the deployment's tag. Throws SearchError when the answer cannot be trusted. */
  byTag(accountId: string, deploymentId: string): Promise<Found[]>;
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export function createSearchClient(auth: { token(): Promise<string> }, deps: { fetch?: typeof fetch } = {}): SearchClient {
  const fetchFn = deps.fetch ?? fetch;
  return {
    async byTag(accountId, deploymentId) {
      const tag = `aa-deployment:${deploymentId}`;
      const found: Found[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        let res: Response;
        let body: unknown;
        try {
          res = await fetchFn(`${URL_BASE}?account_id=${encodeURIComponent(accountId)}&limit=100`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${await auth.token()}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
            body: JSON.stringify({ query: `tags:"${tag}"`, fields: FIELDS, ...(cursor ? { search_cursor: cursor } : {}) }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (!res.ok) throw new SearchError(`IBM Cloud search failed with status ${res.status}.`);
          body = await res.json();
        } catch (e) {
          if (e instanceof SearchError) throw e;
          if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new SearchError('IBM Cloud search did not answer in time.');
          throw new SearchError('IBM Cloud search could not be read.');
        }
        const b = body as { items?: unknown; search_cursor?: unknown } | null;
        if (!b || !Array.isArray(b.items)) throw new SearchError('IBM Cloud search returned an unreadable answer.');
        for (const raw of b.items as Record<string, unknown>[]) {
          const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [];
          // The query can match loosely: keep only what carries exactly this tag.
          if (!tags.includes(tag) || !text(raw.crn)) continue;
          found.push({ name: text(raw.name), type: text(raw.type), region: text(raw.region), resource_group_id: text(raw.resource_group_id), tags, crn: text(raw.crn), family: text(raw.family) });
        }
        const next = text(b.search_cursor);
        if (!next || b.items.length === 0) return found;
        cursor = next;
      }
      throw new SearchError('IBM Cloud search returned too many pages to read.');
    },
  };
}
