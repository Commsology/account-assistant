// The version of the model behind a record (issue 225). Claude: the model id the app sends. OpenRouter: the model
// slug. Bob: the Bob version, read once from `bob --version` and kept. A value that cannot be read is "unknown".

import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { UNKNOWN } from '../changes/recorder.js';
import type { ModelName } from '../store/types.js';
import { claudeModel } from './claude.js';
import { ibmModel } from './ibmInference.js';
import { openrouterModel } from './openrouter.js';

const BOB_VERSION_TIMEOUT_MS = 10_000;

/** Runs `bob` with these words and answers with what it printed. Rejects when Bob is missing or does not answer. */
function runBob(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('bob', args, { env: { PATH: process.env.PATH ?? '', HOME: tmpdir() }, timeout: BOB_VERSION_TIMEOUT_MS }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Reads the version once. A failed or empty read is not kept, so the next call asks Bob again. */
export function bobVersionReader(run: (args: string[]) => Promise<string> = runBob): () => Promise<string> {
  let known: string | undefined;
  return async () => {
    if (known) return known;
    try {
      const first = (await run(['--version'])).split('\n')[0]?.trim();
      if (first) known = first;
      return first || UNKNOWN;
    } catch {
      return UNKNOWN;
    }
  };
}

const readBobVersion = bobVersionReader();

export function modelVersionOf(model: ModelName, claudeChosen?: string, bobVersion: () => Promise<string> = readBobVersion): Promise<string> {
  if (model === 'claude') return Promise.resolve(claudeModel(claudeChosen));
  if (model === 'openrouter') return Promise.resolve(openrouterModel());
  if (model === 'bob') return bobVersion();
  if (model === 'ibm') return Promise.resolve(ibmModel());
  return Promise.resolve(UNKNOWN);
}
