// Bob's licence on the command line (issue 207). The paths are always printed. Only a person at a terminal can accept,
// by typing "accept"; with --json, or when stdin is not a terminal, nothing is asked and nothing is accepted.

import { CliError, type Client } from './api.js';
import type { Out } from './render.js';

const NOT_HERE = "Bob's licence is not accepted. Run aa ask or aa chat --model bob in a terminal to read and accept it.";
const DECLINED = "Bob's licence was not accepted, so Bob cannot answer questions.";

/**
 * Prints the licence files and, at a terminal, asks for a typed "accept". True when the licence is now accepted;
 * otherwise the plain reason to report. Anything other than exactly "accept" declines.
 */
export async function decideLicence(
  licence: { token: string; files: string[] },
  opts: { interactive: boolean; readLine: () => Promise<string | undefined>; client: Client; stderr: Out },
): Promise<true | string> {
  const { stderr } = opts;
  stderr.write('IBM Bob needs its licence accepted before it can answer.\n');
  if (licence.files.length) stderr.write(`Read the licence files:\n${licence.files.map((f) => `  ${f}\n`).join('')}`);
  else stderr.write('Run bob --show-license in a terminal to see the licence files.\n');
  if (!opts.interactive) return NOT_HERE;
  stderr.write('Type accept to accept the licence, or press Enter to decline: ');
  const typed = (await opts.readLine())?.trim();
  const decision = typed === 'accept' ? 'accept' : 'decline';
  try {
    const r = await opts.client.licence(licence.token, decision);
    if (decision === 'decline') return r.message ?? DECLINED;
    if (r.ok && r.accepted) {
      stderr.write('Licence accepted. Asking the question again.\n');
      return true;
    }
    return r.reason ?? DECLINED;
  } catch (err) {
    if (err instanceof CliError) return err.message;
    throw err;
  }
}
