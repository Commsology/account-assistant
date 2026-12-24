// Issue 359: the model's run_command calls in one turn run at the same time and share the conversation's one CLI
// home, so a call that changes the region must not run while another call in that conversation runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import { runCommandTool } from '../tools/runCommand.js';
import type { ToolContext } from '../tools/types.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const ok = (stdout: string): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [] });
const tick = () => new Promise((r) => setTimeout(r, 5));

let root: string;
let sessions: Map<string, CliSession>;

function sessionFor(id: string): CliSession {
  let s = sessions.get(id);
  if (!s) {
    const workDir = path.join(root, 'work', id);
    fs.mkdirSync(workDir, { recursive: true });
    s = { workDir, appHome: root, sessionHome: path.join(root, 'sessions', id) } as unknown as CliSession;
    sessions.set(id, s);
  }
  return s;
}

const ctx = (conversationId = 'conv-1234'): ToolContext => ({ client: {} as never, apiKey: '', signal: new AbortController().signal, emit: () => {}, conversationId });
const tool = () => runCommandTool({ session: sessionFor, named: () => [], iamToken: async () => 'fake-iam-token', exact: [] });
const outputs = (r: { data: unknown }) => (r.data as { results: { output: string }[] }).results.map((x) => x.output);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-st-'));
  sessions = new Map();
  run.mockReset();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('run_command calls at the same time in one conversation', () => {
  // One region per session, as the CLI home keeps it: `ibmcloud target -r` sets it, any other line reads it.
  function sharedRegion() {
    const region = new Map<CliSession, string>();
    let running = 0;
    let most = 0;
    run.mockImplementation(async (c, s) => {
      running++;
      most = Math.max(most, running);
      try {
        await tick();
        const m = /target -r (\S+)/.exec(c.line);
        if (m) {
          region.set(s, m[1]);
          return ok(`Region: ${m[1]}`);
        }
        await tick();
        return ok(`VPCs in ${region.get(s) ?? 'none'}`);
      } finally {
        running--;
      }
    });
    return { most: () => most };
  }

  it('gives each call that sets a region only its own region', async () => {
    sharedRegion();
    const t = tool();
    const [gb, es] = await Promise.all([
      t.run(ctx(), { commands: ['ibmcloud target -r eu-gb', 'ibmcloud is vpcs'], why: 'list' }),
      t.run(ctx(), { commands: ['ibmcloud target -r eu-es', 'ibmcloud is vpcs'], why: 'list' }),
    ]);
    expect(outputs(gb)).toEqual(['Region: eu-gb', 'VPCs in eu-gb']);
    expect(outputs(es)).toEqual(['Region: eu-es', 'VPCs in eu-es']);
  });

  it('does not run a call that reads while another call changes the region', async () => {
    sharedRegion();
    const t = tool();
    await t.run(ctx(), { commands: ['ibmcloud target -r eu-de'], why: 'set' });
    const [read, moved] = await Promise.all([
      t.run(ctx(), { commands: ['ibmcloud is vpcs'], why: 'list' }),
      t.run(ctx(), { commands: ['ibmcloud target -r us-south', 'ibmcloud is vpcs'], why: 'list' }),
    ]);
    expect(outputs(read)).toEqual(['VPCs in eu-de']);
    expect(outputs(moved)).toEqual(['Region: us-south', 'VPCs in us-south']);
  });

  it('treats a cluster config as a change too', async () => {
    const order: string[] = [];
    run.mockImplementation(async (c) => {
      order.push(`start ${c.line}`);
      await tick();
      order.push(`end ${c.line}`);
      return ok('');
    });
    const t = tool();
    await Promise.all([
      t.run(ctx(), { commands: ['ibmcloud oc cluster config -c lab'], why: 'set' }),
      t.run(ctx(), { commands: ['oc get vm'], why: 'list' }),
    ]);
    expect(order).toEqual(['start ibmcloud oc cluster config -c lab', 'end ibmcloud oc cluster config -c lab', 'start oc get vm', 'end oc get vm']);
  });

  it('still runs calls that change nothing at the same time', async () => {
    const r = sharedRegion();
    const t = tool();
    await Promise.all([1, 2, 3].map(() => t.run(ctx(), { commands: ['ibmcloud is vpcs'], why: 'list' })));
    expect(r.most()).toBe(3);
  });

  it('does not hold up another conversation', async () => {
    const r = sharedRegion();
    const t = tool();
    await Promise.all([
      t.run(ctx('conv-a'), { commands: ['ibmcloud target -r eu-gb', 'ibmcloud is vpcs'], why: 'list' }),
      t.run(ctx('conv-b'), { commands: ['ibmcloud target -r eu-es', 'ibmcloud is vpcs'], why: 'list' }),
    ]);
    expect(r.most()).toBe(2);
  });
});
