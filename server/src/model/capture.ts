import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../logger.js';

let counter = 0;

/**
 * Test instrument for acceptance item 4. When AA_CAPTURE_DIR is set, writes the request body sent to the
 * model to `<dir>/<time>-<n>.json` (mode 0600; the directory is made 0700 if missing). Call it with the body
 * as it goes out, after the output check (for Claude, the request parameters). The write is synchronous.
 * A folder that already exists keeps its own mode. Otherwise does nothing. A failure logs one line with no content
 * and never reaches the chat path.
 */
export function captureModelInput(payload: unknown): void {
  const dir = process.env.AA_CAPTURE_DIR?.trim();
  if (!dir) return;
  try {
    const body = JSON.stringify(payload);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    counter += 1;
    writeFileSync(join(dir, `${Date.now()}-${counter}.json`), body, { mode: 0o600 });
  } catch {
    logger.warn('model input capture failed');
  }
}
