// write_as_is_document (plan 8, Task 21): reads one VPC, resource group or cluster with a fixed list of read lines and
// writes an as-is record (page, Word file, draw.io diagram) into the conversation's work folder. The lines go through
// the same sort, runner and output check as run_command, so the file rules and the secret check apply to them. The
// record is drawn only from what the lines returned; a line that failed is listed as not checked and drawn as nothing.

import { z } from 'zod';
import { cleanName, collectAsIs, type AsIsInventory, type AsIsRun, type AsIsScope } from '../asis/collect.js';
import { asIsDocModel } from '../asis/document.js';
import { asIsScene } from '../asis/scene.js';
import { classify } from '../command/classify.js';
import type { CliSession } from '../command/cliSession.js';
import { checkOutput, maskForRecord } from '../command/output.js';
import { runClassified } from '../command/runner.js';
import { renderDocx } from '../docs/docx.js';
import { sceneToMxfile } from '../docs/diagram/mxfile.js';
import { renderHtml } from '../docs/html.js';
import { defaultIcons } from '../docs/icons.js';
import { contextFor, recorderFor, type RunCommandDeps } from './runCommand.js';
import type { ReadTool, ToolContext, ToolResult } from './types.js';
import { docSlug, writeDocumentFiles } from './workFiles.js';

export type AsIsToolDeps = Pick<RunCommandDeps, 'session' | 'named' | 'iamToken' | 'exact' | 'home'>;

// The scope goes into command lines, so each value is a plain word: no spaces, quotes, or shell characters.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REGION = /^[a-z]{2}-[a-z0-9]{2,12}$/;

const scopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('vpc'), id: z.string().regex(ID), region: z.string().regex(REGION) }),
  z.object({ kind: z.literal('resource_group'), name: z.string().regex(NAME) }),
  z.object({ kind: z.literal('cluster'), name: z.string().regex(NAME) }),
]);
const input = z.object({ scope: scopeSchema });

const DESCRIPTION = [
  'Writes an as-is record (a page, a Word file and a draw.io diagram) of one VPC (by id and region), one resource group or one cluster (by name).',
  'The tool reads the resource itself with a fixed list of read-only lines; do not run those lines first.',
  'The record shows only what those lines returned. Anything that could not be read is listed under Not checked in the record and in this result: say so to the user, and do not describe it.',
  'The result names the files; the user opens them from the link the app shows.',
].join(' ');

const KIND_IN_NAME = { vpc: 'vpc', resource_group: 'resource-group', cluster: 'cluster' } as const;

/** A file-name part from a resource name (see docSlug). */
export const asIsSlug = docSlug;

// One collection at a time per CLI session: `ibmcloud target -r` changes the region for everything that runs after it
// in that conversation, so two collections for different regions must not interleave.
const locks = new WeakMap<object, Promise<unknown>>();
function exclusive<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => undefined));
  return run;
}

const refused = (reason: string): ToolResult => ({ data: { status: 'refused', reason }, unchecked: [], calls: [] });
const oneLine = (s: string): string => cleanName(s.replace(/\s+/g, ' ').trim().slice(0, 200));
const wantsJson = (line: string): boolean => / (--output|-o) json$/.test(line);

type Rec = Awaited<ReturnType<typeof recorderFor>>;

function runnerFor(ctx: ToolContext, deps: AsIsToolDeps, session: CliSession, rec: Rec, ranLines: { command: string; exit_code: number | null }[]): AsIsRun {
  return async (line) => {
    const c = classify(line, contextFor(session, deps.named(), deps.home));
    if (c.verdict.kind !== 'read') return { ok: false, reason: c.verdict.kind === 'refused' ? c.verdict.reason : 'the line needs approval, so it was not run' };
    const r = await runClassified(c, session, { signal: ctx.signal, iamToken: deps.iamToken, approved: false, exact: deps.exact });
    const command = maskForRecord(line, deps.exact);
    ranLines.push({ command, exit_code: r.exitCode });
    // Best effort, like run_command's reads: a read still answers when its record cannot be written. The output is never recorded.
    if (rec) {
      await rec
        .record('command', { command, exit_code: r.exitCode, ...(r.timedOut ? { timed_out: true } : {}), conversation_id: ctx.conversationId })
        .catch((e: unknown) => console.error('record failed:', e instanceof Error ? e.constructor.name : typeof e));
    }
    if (r.timedOut) return { ok: false, reason: 'the command took too long' };
    const err = oneLine(checkOutput(r.stderr, deps.exact).text);
    if (r.exitCode !== 0) return { ok: false, reason: `exit ${r.exitCode ?? 'none'}${err ? `: ${err}` : ''}` };
    if (!wantsJson(line)) return { ok: true };
    if (r.truncated) return { ok: false, reason: 'the answer was too long and was cut off' };
    try {
      return { ok: true, json: JSON.parse(checkOutput(r.stdout, deps.exact).text) as unknown };
    } catch {
      return { ok: false, reason: 'the answer was not JSON' };
    }
  };
}

const nameOf = (inv: AsIsInventory): string => inv.vpc?.name ?? inv.cluster?.name ?? inv.name;

export function writeAsIsTool(deps: AsIsToolDeps): ReadTool {
  return {
    name: 'write_as_is_document',
    description: DESCRIPTION,
    input,
    async run(ctx: ToolContext, raw: unknown): Promise<ToolResult> {
      const { scope } = input.parse(raw) as { scope: AsIsScope };
      let session: CliSession;
      try {
        if (!ctx.conversationId) throw new Error('no conversation');
        session = deps.session(ctx.conversationId);
      } catch {
        return refused('Documents can only be written inside a conversation in the local app.');
      }
      return exclusive(session, async () => {
        let rec: Rec;
        try {
          rec = await recorderFor(ctx);
        } catch {
          rec = undefined;
        }
        const commands: { command: string; exit_code: number | null }[] = [];
        const { inventory, ran, unchecked } = await collectAsIs(scope, runnerFor(ctx, deps, session, rec, commands));
        const model = asIsDocModel(inventory, ran, unchecked);
        const scene = asIsScene(inventory);
        const icons = defaultIcons();
        const bodies = { html: renderHtml(model, icons), docx: await renderDocx(model, icons), drawio: sceneToMxfile(scene, icons) };

        const identity = `${scope.kind}:${scope.kind === 'vpc' ? scope.id : scope.name}`;
        const { base, v } = writeDocumentFiles(session.workDir, `as-is-${KIND_IN_NAME[scope.kind]}-${asIsSlug(nameOf(inventory))}`, identity, bodies);
        const files = { html: `/api/work/${ctx.conversationId}/${base}.html`, docx: `/api/work/${ctx.conversationId}/${base}.docx`, drawio: `/api/work/${ctx.conversationId}/${base}.drawio` };
        ctx.emit({ event: 'local_document', data: { kind: 'as-is', title: model.title, files } });
        return {
          data: { status: 'written', title: model.title, version: v, files, commands_run: ran, unchecked },
          unchecked,
          calls: [],
          commands,
        };
      });
    },
  };
}
