import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// server/src/ibm and server/dist/ibm both sit three levels below the repo root.
const { version } = JSON.parse(
  readFileSync(path.resolve(here, '../../..', 'package.json'), 'utf-8'),
) as { version: string };

/** Sent on every outbound IBM Cloud request, so IBM can tell this client apart. */
export const USER_AGENT = `account-assistant/${version}`;
