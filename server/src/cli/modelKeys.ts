// One cheap, authenticated, read-only call per model provider, so aa doctor can tell a key that works from one that
// was refused (issue 208). Neither call starts a model run or costs anything. The key goes only in the request header
// and is never written anywhere. Both calls were tried on 2026-12-08 with a made-up key and both answered 401.

export type CheckableKey = 'claude' | 'openrouter';
export type ModelKeyState = 'ok' | 'rejected' | 'unreachable';

const CALLS: Record<CheckableKey, (key: string) => { url: string; headers: Record<string, string> }> = {
  // Lists one model.
  claude: (key) => ({ url: 'https://api.anthropic.com/v1/models?limit=1', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }),
  // Reads the key's own details.
  openrouter: (key) => ({ url: 'https://openrouter.ai/api/v1/key', headers: { Authorization: `Bearer ${key}` } }),
};

/** The host doctor names when it cannot be reached. */
export const MODEL_HOST: Record<CheckableKey, string> = { claude: 'api.anthropic.com', openrouter: 'openrouter.ai' };

/** Only a 401 or 403 means the key was refused. A network error or any other status says nothing about the key. */
export async function checkModelKey(id: CheckableKey, key: string, fetchFn: typeof fetch = fetch): Promise<ModelKeyState> {
  const { url, headers } = CALLS[id](key);
  try {
    const r = await fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(10_000) });
    if (r.ok) return 'ok';
    return r.status === 401 || r.status === 403 ? 'rejected' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}
