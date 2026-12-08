import { exchangeCrToken, exchangeToken } from '../ibm/token.js';
import { createCosStore } from './cos.js';
import { createFileStore } from './file.js';
import { createMemoryStore } from './memory.js';
import type { Store } from './types.js';

/**
 * The store the server uses. With AA_STORE_DIR it is a folder on this computer. With AA_STORE_ENDPOINT and AA_STORE_BUCKET it is Object Storage, reached
 * either as a Code Engine trusted profile (AA_STORE_PROFILE, no key) or with an API key
 * (AA_STORE_API_KEY, for a laptop). Otherwise it is in memory, and nothing survives a restart.
 */
export function createStoreFromEnv(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Store {
  if (env.AA_STORE_DIR) return createFileStore(env.AA_STORE_DIR);
  const{ AA_STORE_ENDPOINT: endpoint, AA_STORE_BUCKET: bucket, AA_STORE_API_KEY: key, AA_STORE_PROFILE: profile } = env;
  if (!endpoint || !bucket || !(key || profile)) {
    console.warn('No record store configured: records are kept in memory only.');
    return createMemoryStore();
  }
  let cached: { token: string; at: number } | null = null;
  return createCosStore({
    endpoint,
    bucket,
    fetchFn,
    credential: async () => {
      if (cached && Date.now() - cached.at < 30 * 60_000) return cached.token;
      cached = {
        token: profile ? await exchangeCrToken(profile, env.AA_CR_TOKEN_FILE, fetchFn) : await exchangeToken(key as string, fetchFn),
        at: Date.now(),
      };
      return cached.token;
    },
  });
}
