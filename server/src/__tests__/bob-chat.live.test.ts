import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { IbmClient } from '../ibm/client.js';
import { bobChat } from '../model/bob.js';
import type { SSEEvent } from '../model/sse-types.js';
import { DEPLOY_TOOL_DEFS } from '../tools/deploy.js';
import type { ReadTool } from '../tools/types.js';

// Live: a real `bob run` over the real tool server, with a fake tool. AA_BOB_LIVE=1 BOB_API_KEY=...
// AA_BOB_LICENCE_HOME names a home whose Bob settings say the licence was accepted.
const live = process.env.AA_BOB_LIVE === '1' && !!process.env.BOB_API_KEY;
const licence = process.env.AA_BOB_LICENCE_HOME ? { licence: { home: process.env.AA_BOB_LICENCE_HOME } } : {};

const tool: ReadTool = {
  name: 'list_things',
  description: 'Lists the things in a region. Returns the names and a count.',
  input: z.object({ region: z.string() }),
  run: async () => ({ data: ['alpha', 'beta'], count: 2, unchecked: [], calls: [] }),
};

describe.skipIf(!live)('bobChat with the real Bob CLI', () => {
  it('answers from the tool, reports the call, and ends with history and done', async () => {
    const events: SSEEvent[] = [];
    for await (const e of bobChat({
      modelKey: process.env.BOB_API_KEY as string,
      ibmKey: 'ibm-not-used',
      ibm: {} as IbmClient,
      tools: [tool],
      history: [],
      userMessage: 'Use list_things for region eu-de and tell me the names and the count.',
      signal: new AbortController().signal,
      ...licence,
    })) {
      events.push(e);
    }
    const names = events.map((e) => e.event);
    expect(names).toContain('tool_start');
    expect(names).toContain('tool_result');
    expect(names.at(-1)).toBe('done');
    expect(names.filter((n) => n === 'error')).toEqual([]);
    const text = events.flatMap((e) => (e.event === 'text_delta' ? [e.data.delta] : [])).join('');
    expect(text).toMatch(/alpha/);
    expect(text).toMatch(/beta/);
  }, 180_000);

  // Issue 281: the card is only recorded here; nothing is removed or approved.
  it('asks for the remove card when the user asks to remove a deployment', async () => {
    const def = DEPLOY_TOOL_DEFS.find((d) => d.name === 'propose_deployment')!;
    const asked: unknown[] = [];
    const events: SSEEvent[] = [];
    const propose: ReadTool = { ...def, run: async (_ctx, input) => (asked.push(input), { data: { status: 'awaiting_approval' }, unchecked: [], calls: [] }) };
    for await (const e of bobChat({
      modelKey: process.env.BOB_API_KEY as string,
      ibmKey: 'ibm-not-used',
      ibm: {} as IbmClient,
      tools: [propose],
      history: [
        { role: 'user', content: 'Deploy a VPC with three subnets in us-south.' },
        { role: 'assistant', content: 'Deployment dep-123 is deployed: 1 VPC, 3 subnets and 3 public gateways in us-south.' },
      ],
      userMessage: 'Now remove it and everything it created.',
      signal: new AbortController().signal,
      ...licence,
    })) events.push(e);
    expect(events.filter((e) => e.event === 'error')).toEqual([]);
    expect(events.at(-1)?.event).toBe('done');
    expect(asked).toEqual([{ deployment_id: 'dep-123', action: 'remove' }]);
  }, 180_000);
});
