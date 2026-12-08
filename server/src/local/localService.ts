import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { createApp } from '../app.js';
import { setLogOutput } from '../logger.js';
import { createFileStore } from '../store/file.js';
import type { Corpus } from '../corpus/service.js';
import type { KeyOwner } from './keyCheck.js';
import { localCaller, newRunToken, runTokenGate } from './runToken.js';
import { iamTokenSource } from './service.js';

/** The shipped corpus could not be read, so the installed copy of aa is damaged. */
export class CorpusDamaged extends Error {
  constructor() {
    super('The shipped corpus cannot be read');
    this.name = 'CorpusDamaged';
  }
}

/**
 * The service code (records, approval cards, tools, deployments) running inside `aa`, on 127.0.0.1 only. Its data is a
 * folder under the app home. Its one allowed user is the owner of the user's own key: the IAM ID and account read from the
 * key once at start, so records carry the same IAM ID as ever. It checks no IAM token per call. Each start makes a new
 * random token, held in memory and passed to the laptop app in the same process; a request without it gets a 401. The shipped corpus is loaded before it listens, so search works with no network.
 * Once it listens the live corpus parts refresh in the background; a failed refresh is a warning. Nothing else hosted-only is started: no log shipper,
 * no cluster stepper and no health job.
 */
export async function startLocalService(opts: {
  home: string;
  owner: KeyOwner;
  secret: Buffer;
  /** The user's own key. Deployments run with it, so a build is made as the user. It stays in memory. */
  key: string;
  fetch: typeof fetch;
}): Promise<{ url: string; /** This run's token. The laptop app sends it as its bearer. It is never written or logged. */ token: string; close(): Promise<void> }> {
  // `aa` prints its answer on stdout, so the service's own log lines go to stderr.
  setLogOutput((line) => void process.stderr.write(line));
  const dir = path.join(opts.home, 'service');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = { iamId: opts.owner.iamId.toLowerCase(), account: opts.owner.account.toLowerCase() };
  const access = { users: [owner.iamId], accounts: [], appAccount: owner.account };
  const token = newRunToken();
  const caller = localCaller({ owner: { iamId: opts.owner.iamId, accountId: opts.owner.account }, access, runToken: token, iamToken: iamTokenSource(opts.key, opts.fetch) });
  const service = createApp({ store: createFileStore(dir), access, secret: opts.secret, deployKey: opts.key, fetch: opts.fetch, requestLogging: false, caller });
  const corpus = service.locals.corpus as Corpus;
  try {
    await corpus.load();
  } catch {
    throw new CorpusDamaged();
  }
  // Only a request that carries this run's token gets in. It is checked before the service sees the request, and it fails closed.
  const gate = express();
  gate.use('/api', runTokenGate(token));
  gate.use(service);
  const server = http.createServer(gate);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await corpus.startRefresh();
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        corpus.stop();
        setLogOutput(undefined);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
