import { exchangeTokenWithExpiry } from '../ibm/token.js';

/** What every deploy tool tells the user when there is no key to deploy with. */
export const DEPLOY_NOT_SET_UP = 'Deployments are not set up on this server.';

export type DeployerAuth = {
  token(): Promise<string>;
  /** The refresh token from the same IAM exchange as `token()`. Schematics needs it as a header on plan, apply and destroy. */
  refreshToken(): Promise<string>;
  /** The user's own key, which Projects stores in each configuration and deploys with. Only the Projects client may send it. */
  apiKey(): string;
  configured(): boolean;
};

export type DeployerDeps = {
  /** The user's own IBM Cloud key, handed in by the code that started the app. It is never read from the environment, written to disk or logged. */
  apiKey?: string;
  fetch?: typeof fetch;
  now?: () => number;
  logger?: { warn(message: string): void; error?(message: string): void };
};

const REFRESH_MARGIN_MS = 5 * 60_000;

/**
 * The IAM token of the user's own key. The key is exchanged at once; only the IAM token, its refresh token and the
 * expiry are cached. Without a key nothing is configured.
 */
export function createDeployerAuth(deps: DeployerDeps = {}): DeployerAuth {
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const key = (deps.apiKey ?? '').trim();
  const configured = () => key !== '';

  let cached: { token: string; expiresAt: number; refreshToken?: string } | undefined;
  let inFlight: Promise<{ token: string; refreshToken?: string }> | undefined;

  async function refresh(): Promise<{ token: string; refreshToken?: string }> {
    const result = await exchangeTokenWithExpiry(key, fetchFn);
    cached = result;
    return result;
  }

  async function current(): Promise<{ token: string; refreshToken?: string }> {
    if (!configured()) throw new Error(DEPLOY_NOT_SET_UP);
    if (cached && cached.expiresAt - now() > REFRESH_MARGIN_MS) return cached;
    inFlight ??= refresh()
      .catch((e: unknown) => {
        deps.logger?.warn(`Deployer credential refresh failed: ${e instanceof Error ? e.message : 'unknown error'}`);
        throw e;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  }

  return {
    configured,
    apiKey() {
      if (!configured()) throw new Error(DEPLOY_NOT_SET_UP);
      return key;
    },
    async token() {
      return (await current()).token;
    },
    async refreshToken() {
      const r = (await current()).refreshToken;
      if (!r) throw new Error('The deployer credential has no refresh token.');
      return r;
    },
  };
}
