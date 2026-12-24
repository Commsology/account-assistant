import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit } from '../audit/runAudit.js';
import { runTidy } from '../audit/runTidy.js';
import { bobChat } from '../model/bob.js';
import { claudeChat } from '../model/claude.js';
import { ibmChatFor, setInferenceSettings } from '../model/ibmInference.js';
import { openrouterChat } from '../model/openrouter.js';
import { createLocalApp } from './app.js';
import { ConfigError, ensureHome, foreignOwnerHelp, type LocalConfig } from './config.js';
import { inspectKeys } from './keyCheck.js';
import { CorpusDamaged, startLocalService } from './localService.js';
import { createServiceClient } from './service.js';

export interface LocalHandle {
  /** The one-time address for the browser. */
  url: string;
  port: number;
  runToken: string;
  /** Makes a fresh one-time address; the earlier one stops working. */
  newCodeUrl(): string;
  close(): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src/local and server/dist/local both sit three levels below the repo root.
const staticDir = path.resolve(here, '../../..', 'dist');

/** Opens an address in the default browser. Argv only, no shell. */
export function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The address is printed too, so a missing opener is not an error.
  }
}

/** Turns the two start failures a user can fix into plain advice; any other error is returned as it is. */
function startFailure(e: unknown, home: string): unknown {
  if (e instanceof CorpusDamaged) {
    return new ConfigError('The installed copy of aa is damaged: its built-in reference material cannot be read. Reinstall it with aa update, or run the install steps again.');
  }
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EPERM' || code === 'EACCES') {
    const dir = path.join(home, 'service');
    let owner: number | undefined;
    try {
      owner = fs.statSync(dir).uid;
    } catch {
      owner = undefined;
    }
    const me = process.getuid?.();
    const help = owner !== undefined && me !== undefined && owner !== me ? foreignOwnerHelp(dir, owner) : `aa cannot change the permissions of ${dir}. Run: chmod 700 '${dir}'`;
    return new ConfigError(`aa cannot use its records folder ${dir}. ${help} aa doctor shows the same fix.`);
  }
  return e;
}

/** Starts the app on 127.0.0.1 only. */
export async function startLocal(config: LocalConfig, opts: { open: boolean; port?: number }): Promise<LocalHandle> {
  // Issue 218 review M1: two keys must be two identities, the read one a service ID, in one account.
  const keys = await inspectKeys(config, fetch);
  if ('refused' in keys) throw new ConfigError(keys.refused);
  ensureHome(config.home);
  setInferenceSettings(config.inference);
  const runToken = randomBytes(32).toString('hex');
  // The service is this process's own, with a new signing secret each run, so a card from an earlier run is refused.
  // With the AA_SERVICE_URL test override there is no local service to start or close.
  const service =
    config.serviceUrl === undefined
      ? await startLocalService({ home: config.home, owner: keys.owner, secret: randomBytes(32), key: config.keys.ibm, fetch }).catch((e: unknown) => {
          throw startFailure(e, config.home);
        })
      : { url: config.serviceUrl, token: undefined as string | undefined, close: async (): Promise<void> => undefined };
  // The local service is already listening: if the app cannot be built or cannot listen, it must not be left running.
  let app: ReturnType<typeof createLocalApp>;
  let server: http.Server;
  try {
    app = createLocalApp({
      config,
      fetch,
      staticDir,
      chatByModel: { claude: claudeChat, openrouter: openrouterChat, bob: bobChat, ibm: ibmChatFor(() => config.inference) },
      runAudit,
      runTidy,
      service: createServiceClient({ baseUrl: service.url, ibmKey: config.keys.ibm, ...(service.token === undefined ? {} : { serviceToken: service.token }), fetch }),
      secret: randomBytes(32),
      runToken,
      newCode: () => randomBytes(32).toString('hex'),
    });
    server = http.createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, '127.0.0.1', resolve);
    });
  } catch (e) {
    await service.close();
    throw e;
  }
  const port = (server.address() as AddressInfo).port;
  app.locals.port = port;
  const addressFor = (code: string): string => `http://127.0.0.1:${port}/auth?code=${code}`;
  const handle: LocalHandle = {
    url: addressFor(app.locals.code as string),
    port,
    runToken,
    newCodeUrl: () => addressFor((app.locals.newCode as () => string)()),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }).then(() => service.close()),
  };
  if (opts.open) openBrowser(handle.url);
  return handle;
}
