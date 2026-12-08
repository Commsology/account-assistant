import { workFolderDigest } from '../command/workHash.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CARD_TOKEN_MAX, verifyCard, type CommandCard } from '../command/card.js';
import type { CliSession } from '../command/cliSession.js';
import { runClassified, type RunResult } from '../command/runner.js';
import type { SSEEvent } from '../model/sse-types.js';
import { Sources } from '../model/sources.js';
import { createMemoryStore } from '../store/memory.js';
import { StoreUnavailable, type Store } from '../store/types.js';
import { createRanReads, namedFromHistory, runCommandTool } from '../tools/runCommand.js';
import { createSkillReads } from '../tools/skills.js';
import { createCorpusReads } from '../tools/remote.js';
import { systemPrompt } from '../model/systemPrompt.js';
import { createLoopGuard, effectOf, STOP_NOTE, type LoopGuard } from '../command/loopGuard.js';
import type { ToolContext } from '../tools/types.js';
import { toAnthropicTools } from '../tools/registry.js';

vi.mock('../command/runner.js', async (orig) => ({ ...(await orig<typeof import('../command/runner.js')>()), runClassified: vi.fn() }));
const run = vi.mocked(runClassified);

const secret = Buffer.alloc(32, 7);
const KEY = 'fake-model-key-0123456789';
let root: string;
let session: CliSession;
// Where the conversation's CLI is pointed, as the session reads it, and the cluster the app signed oc in to.
let now: Awaited<ReturnType<CliSession['readTarget']>>;
let cluster: { id: string; name: string } | undefined;
const readTarget = vi.fn();

const ok = (stdout: string, over: Partial<RunResult> = {}): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated: false, removed: [], ...over });

function ctxWith(store: Store, events: SSEEvent[] = []): ToolContext {
  return {
    client: {} as never,
    apiKey: '',
    signal: new AbortController().signal,
    emit: (e) => events.push(e),
    conversationId: 'conv-1234',
    changes: { identity: async () => ({ iamId: 'IBMid-1', accountId: 'acc-1' }), store, secret, model: 'claude' },
  };
}

function tool(named: string[] = []) {
  return runCommandTool({ session: () => session, named: () => named, iamToken: async () => 'fake-iam-token', exact: [KEY] });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-rc-'));
  now = { account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } };
  cluster = { id: 'cl-1', name: 'lab' };
  readTarget.mockReset();
  readTarget.mockImplementation(async () => now);
  session = { workDir: path.join(root, 'work', 'conv-1234'), appHome: root, sessionHome: path.join(root, 'sessions', 'conv-1234'), readTarget, pinnedCluster: () => cluster } as unknown as CliSession;
  fs.mkdirSync(session.workDir, { recursive: true });
  run.mockReset();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('run_command', () => {
  it('is named run_command and checks its input', () => {
    const t = tool();
    expect(t.name).toBe('run_command');
    expect(t.input.safeParse({ commands: [], why: 'x' }).success).toBe(false);
    expect(t.input.safeParse({ commands: Array(21).fill('ls'), why: 'x' }).success).toBe(false);
    expect(t.input.safeParse({ commands: ['ls'], why: '' }).success).toBe(false);
    expect(t.input.safeParse({ commands: ['ls'], why: 'x' }).success).toBe(true);
    expect(t.description).toMatch(/separate lines/);
    expect(t.description).toMatch(/> file/);
    expect(toAnthropicTools([t])[0].strict).toBe(false);
  });

  it('reads run and return checked output', async () => {
    const store = createMemoryStore();
    run.mockResolvedValueOnce(ok(`{"name":"vpc-1","password":"hunter22"} ${KEY}`)).mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'not found' }));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud is vpcs --output json', 'ibmcloud resource groups'], why: 'list' });
    expect(run).toHaveBeenCalledTimes(2);
    const [c, s, opts] = run.mock.calls[0];
    expect(c.verdict.kind).toBe('read');
    expect(s).toBe(session);
    expect(opts.approved).toBe(false);
    expect(opts.exact).toEqual([KEY]);
    const data = r.data as { results: { command: string; exit_code: number | null; output: string; removed?: string[] }[] };
    expect(data.results.map((x) => x.command)).toEqual(['ibmcloud is vpcs --output json', 'ibmcloud resource groups']);
    expect(data.results[0].output).not.toContain('hunter22');
    expect(data.results[0].output).not.toContain(KEY);
    expect(data.results[0].output).toContain('[removed: may hold a secret]');
    expect(data.results[1]).toMatchObject({ exit_code: 1, output: expect.stringContaining('not found') });
    // Each read that ran is recorded as a command record; output is never recorded.
    const recs = await store.listRecords('IBMid-1', {});
    // Newest first.
    const cmd = recs.filter((x) => x.type === 'command').reverse();
    expect(cmd.map((x) => x.detail.command)).toEqual(['ibmcloud is vpcs --output json', 'ibmcloud resource groups']);
    expect(cmd[1].detail.exit_code).toBe(1);
    expect(JSON.stringify(cmd)).not.toContain('vpc-1');
  });

  it('a failed read gives the model its error text, after the output check and within the cap', async () => {
    const store = createMemoryStore();
    const pw = 'Zq9fakeStderrPw-78';
    run.mockResolvedValueOnce(ok('', { exitCode: 1, stderr: `FAILED\nError: Region is not set. Provide a region from the command line or CLI context.\npassword: ${pw}\n${KEY}\n${'e'.repeat(70_000)}` }));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud atracker target ls'], why: 'list targets' });
    expect(run.mock.calls[0][0].verdict.kind).toBe('read');
    const data = r.data as { results: { exit_code: number | null; output: string }[] };
    expect(data.results[0].exit_code).toBe(1);
    expect(data.results[0].output).toContain('Region is not set.');
    expect(data.results[0].output).not.toContain(pw);
    expect(data.results[0].output).not.toContain(KEY);
    expect(data.results[0].output).toContain('[removed: may hold a secret]');
    expect(data.results[0].output).toMatch(/\[cut: \d+ more characters not shown\]$/);
    expect(data.results[0].output.length).toBeLessThanOrEqual(60_100);
  });

  it('a read still answers when its record cannot be written', async () => {
    const store = { ...createMemoryStore(), appendRecord: vi.fn(async () => { throw new StoreUnavailable(); }) };
    run.mockResolvedValueOnce(ok('fine'));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect((r.data as { results: { output: string }[] }).results[0].output).toBe('fine');
  });

  it('the card, its proposal record and the command records name the conversation, model and version', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    run.mockResolvedValueOnce(ok('vpc-a'));
    const ctx = ctxWith(store, events);
    ctx.changes!.modelVersion = async () => '2.1.0';
    await tool().run(ctx, { commands: ['ibmcloud is vpcs', 'ibmcloud is vpc-create v1'], why: 'Make the VPC.' });
    expect((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card.model_version).toBe('2.1.0');
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((r) => r.type).sort()).toEqual(['command', 'proposal']);
    for (const r of recs) expect(r).toMatchObject({ conversation_id: 'conv-1234', model_version: '2.1.0' });
  });

  it('the proposal record holds the place the card pins and its preview, for the approvals view', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(store, events), { commands: ['ibmcloud is vpc-create v1'], why: 'Make the VPC.' });
    const card = (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card;
    const proposal = (await store.listRecords('IBMid-1', {})).find((r) => r.type === 'proposal')!;
    expect(card.place).not.toBeNull();
    expect(proposal.detail).toMatchObject({ card_id: card.id, place: card.place, preview: card.preview });
  });

  it('a version that cannot be read is "unknown" on the card and the records', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    const ctx = ctxWith(store, events);
    ctx.changes!.modelVersion = async () => {
      throw new Error('no bob');
    };
    await tool().run(ctx, { commands: ['ibmcloud is vpc-create v1'], why: 'Make the VPC.' });
    expect((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card.model_version).toBe('unknown');
    expect((await store.listRecords('IBMid-1', {}))[0]!.model_version).toBe('unknown');
  });

  it('a refused line runs nothing', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(store, events), { commands: ['ibmcloud is vpcs', 'cat ~/.aws/credentials', 'printenv'], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    const data = r.data as { status: string; refused: { command: string; reason: string }[] };
    expect(data.status).toBe('refused');
    expect(data.refused.map((x) => x.command)).toEqual(['cat ~/.aws/credentials', 'printenv']);
    expect(data.refused[0].reason).toMatch(/secret/i);
  });

  it('a card is emitted for the lines that are not reads, recorded as a proposal, and only the reads run', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    run.mockResolvedValueOnce(ok('vpc-a'));
    const r = await tool(['/tmp/named.txt']).run(ctxWith(store, events), { commands: ['ibmcloud is vpcs', 'ibmcloud is vpc-create v1'], why: 'Make the VPC you asked for.' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].line).toBe('ibmcloud is vpcs');
    expect(run.mock.calls[0][2].approved).toBe(false);
    expect(events).toHaveLength(1);
    const e = events[0] as Extract<SSEEvent, { event: 'command_card' }>;
    expect(e.event).toBe('command_card');
    expect(e.data.token.startsWith('cmd.')).toBe(true);
    const card: CommandCard = verifyCard(e.data.token, secret, Date.now());
    expect(card).toEqual(e.data.card);
    expect(card).toMatchObject({
      lines: ['ibmcloud is vpc-create v1'],
      targets: ['IBM Cloud account'],
      why: 'Make the VPC you asked for.',
      risk: 'medium',
      deletes: false,
      conversation_id: 'conv-1234',
      iam_id: 'IBMid-1',
      account_id: 'acc-1',
      model: 'claude',
      named: ['/tmp/named.txt'],
    });
    expect(card.exp).toBeGreaterThan(Date.now() + 29 * 60_000);
    const data = r.data as Record<string, unknown>;
    expect(data).toEqual({
      results: [{ command: 'ibmcloud is vpcs', exit_code: 0, output: 'vpc-a' }],
      status: 'awaiting_approval',
      card_id: card.id,
      lines: card.lines,
      read_this_first: card.read_first,
      note: expect.stringMatching(/^1 read line ran at once; its output is in results\. 1 line waits on a card for the user's approval and has not run\./),
    });
    expect(JSON.stringify(data)).not.toContain('cmd.');
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((x) => x.type).sort()).toEqual(['command', 'proposal']);
    expect(recs.find((x) => x.type === 'proposal')?.detail).toMatchObject({ card_id: card.id, lines: card.lines, risk: 'medium', deletes: false, conversation_id: 'conv-1234' });
  });

  it('a batch of reads with one change: every read runs now, in order, and only the change waits', async () => {
    const events: SSEEvent[] = [];
    run.mockResolvedValueOnce(ok('target')).mockResolvedValueOnce(ok('[]')).mockResolvedValueOnce(ok('3'));
    const lines = [
      'ibmcloud target',
      'ibmcloud ks clusters --output json',
      'ibmcloud is vpc-create v1',
      'ibmcloud resource service-instances --service-name containers-kubernetes --output json | jq length',
    ];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: lines, why: 'Count clusters.' });
    expect(run.mock.calls.map((c) => c[0].line)).toEqual([lines[0], lines[1], lines[3]]);
    const card = (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card;
    expect(card.lines).toEqual([lines[2]]);
    const data = r.data as { results: { command: string; output: string }[]; status: string; lines: string[]; note: string };
    expect(data.results.map((x) => [x.command, x.output])).toEqual([[lines[0], 'target'], [lines[1], '[]'], [lines[3], '3']]);
    expect(data.status).toBe('awaiting_approval');
    expect(data.lines).toEqual([lines[2]]);
    expect(data.note).toMatch(/^3 read lines ran at once; their output is in results\. 1 line waits on a card/);
    expect(data.note).toMatch(/do not show what the card lines would change/);
  });

  it('a card of only changes says nothing ran', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1', 'ibmcloud is vpc-create v2'], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    const data = r.data as Record<string, unknown>;
    expect(data.results).toBeUndefined();
    expect(data.note).toMatch(/^No line ran\. 2 lines wait on a card for the user's approval and have not run\. Read this first/);
  });

  it('when the card cannot be made because records are down, the reads that ran are still returned and the card is refused', async () => {
    const store = { ...createMemoryStore(), appendRecord: vi.fn(async () => { throw new StoreUnavailable(); }) };
    const events: SSEEvent[] = [];
    run.mockResolvedValueOnce(ok('vpc-a'));
    const r = await tool().run(ctxWith(store, events), { commands: ['ibmcloud is vpcs', 'ibmcloud is vpc-create v1'], why: 'x' });
    expect(events).toEqual([]);
    const data = r.data as { results: { output: string }[]; status: string; reason: string; note: string };
    expect(data.results[0].output).toBe('vpc-a');
    // "refused" always means nothing ran; here the reads ran, so the status says only the card was refused.
    expect(data.status).toBe('partly_refused');
    expect(data.reason).toMatch(/Records are unavailable/);
    expect(data.note).toMatch(/^1 read line ran at once; its output is in results\. 1 line was not put on a card and has not run\./);
  });

  it('a card line the runner would stop refuses the call before any read runs', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpcs', 'ibmcloud is vpc-create v1 | tee out.json'], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(r.data).toMatchObject({ status: 'refused' });
  });

  it('a card too large to approve refuses the call before any read runs', async () => {
    const store = createMemoryStore();
    const quoted = Array.from({ length: 19 }, () => `mytool '${'"'.repeat(7_980)}'`);
    const r = await tool().run(ctxWith(store, []), { commands: ['ibmcloud is vpcs', ...quoted], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
  });

  it('a secret value on a card line is kept off the stored record but stays on the card', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    const line = 'kubectl create secret generic db --from-literal=password=hunter2';
    await tool().run(ctxWith(store, events), { commands: [line], why: 'Make the secret' });
    const e = events[0] as Extract<SSEEvent, { event: 'command_card' }>;
    expect(e.data.card.lines).toEqual([line]);
    const recs = await store.listRecords('IBMid-1', {});
    expect(JSON.stringify(recs)).not.toContain('hunter2');
    expect((recs[0].detail as { lines: string[] }).lines[0]).toContain('--from-literal=password=');
  });

  it('a read record and the why text keep secret values out of storage', async () => {
    const store = createMemoryStore();
    run.mockResolvedValueOnce(ok('fine'));
    await tool().run(ctxWith(store), { commands: ['grep password=Zx9Qw8Er7Ty6Ui5Op notes.txt'], why: 'Check it with apikey=Hunter2xyz99' });
    await tool().run(ctxWith(store), { commands: ['kubectl create secret generic db --from-literal=password=hunter2'], why: 'Make it, token: Hunter2xyz99' });
    const recs = await store.listRecords('IBMid-1', {});
    expect(recs.map((x) => x.type)).toEqual(expect.arrayContaining(['command', 'proposal']));
    const text = JSON.stringify(recs);
    for (const s of ['Zx9Qw8Er7Ty6Ui5Op', 'Hunter2xyz99', 'hunter2']) expect(text).not.toContain(s);
  });

  it('no record, no card', async () => {
    const store = { ...createMemoryStore(), appendRecord: vi.fn(async () => { throw new StoreUnavailable(); }) };
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(store, events), { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
    expect(events).toEqual([]);
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(r.data)).toMatch(/Records are unavailable/);
  });

  it('an unknown program makes the card high risk', async () => {
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: ['mytool --go'], why: 'x' });
    expect((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card).toMatchObject({ risk: 'high', deletes: false, targets: ['this laptop'] });
  });

  it('python3 code and a changing command on a remote host make the card high risk', async () => {
    for (const line of ["python3 -c 'print(1)'", "ssh host1 'mytool --go'"]) {
      const events: SSEEvent[] = [];
      await tool().run(ctxWith(createMemoryStore(), events), { commands: [line], why: 'x' });
      expect((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card.risk).toBe('high');
    }
  });

  it('a card that can run code of its own or a shell is high risk; a plain known change is medium', async () => {
    const high = [
      `awk 'BEGIN{system("touch /tmp/x")}'`,
      "sed 'e date' x.txt",
      'oc exec web-1 -- dd if=/dev/zero of=/dev/sda',
      "oc rsh web-1 sh -c 'echo hi'",
      'oc debug node/n1',
      'kubectl cp web-1:/etc/hosts h.txt',
      'virtctl ssh vm1',
      'ansible-playbook site.yml',
      'terraform apply -auto-approve',
      'ibmcloud plugin install vpc-infrastructure',
    ];
    for (const line of high) {
      const events: SSEEvent[] = [];
      await tool().run(ctxWith(createMemoryStore(), events), { commands: [line], why: 'x' });
      const e = events[0] as Extract<SSEEvent, { event: 'command_card' }> | undefined;
      expect([line, e?.data.card.risk]).toEqual([line, 'high']);
    }
    for (const line of ['ibmcloud is vpc-create v1', 'oc scale deploy web --replicas=2', 'kubectl annotate deploy web a=b']) {
      const events: SSEEvent[] = [];
      await tool().run(ctxWith(createMemoryStore(), events), { commands: [line], why: 'x' });
      expect([line, (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card.risk]).toEqual([line, 'medium']);
    }
  });

  const cardOf = async (line: string) => {
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: [line], why: 'x' });
    return (events[0] as Extract<SSEEvent, { event: 'command_card' }> | undefined)?.data.card;
  };

  it('risk is medium only for a subcommand on the plain-change list; anything else is high', async () => {
    const high = [
      'oc adm must-gather',
      'virtctl guestfs pvc-1',
      'oc image extract quay.io/x/y --path /:out',
      'oc adm release extract --to out',
      'oc set image deploy/web web=quay.io/x/y',
      'kubectl create deployment web --image=quay.io/x/y',
      'kubectl create job j --image=quay.io/x/y',
      'oc new-app quay.io/x/y',
      'oc apply -f app.yaml',
      'kubectl scale deploy web --replicas=2 --as admin',
      'ibmcloud ce app create --name a --image quay.io/x/y',
      'ibmcloud schematics apply --id w1',
      'ibmcloud someplugin thing-create x',
      'ibmcloud cr image-rm x',
      'ibmcloud is instance-create vsi vpc-1 eu-de-1 bx2-2x8 subnet-1 --user-data @init.sh',
      `oc patch deploy web -p '{"spec":{"template":{"spec":{"containers":[{"name":"web","securityContext":{"privileged":true}}]}}}}'`,
      'kubectl patch deploy web --type merge -p x',
      'oc replace -f app.yaml',
      'oc edit deploy web',
      'oc set env deploy/web A=b',
      'ibmcloud is instance-create vsi vpc-1 eu-de-1 bx2-2x8 subnet-1 --template-file t.json',
      'ibmcloud ks cluster create vpc-gen2 --name c1 --config-file c.yaml',
      'ibmcloud is key-create k1 --key-file-path k.pub',
      'ibmcloud is instance-create vsi vpc-1 eu-de-1 bx2-2x8 subnet-1 --keys-dir d',
      'oc create clusterrolebinding me --clusterrole=cluster-admin --user=me',
      'oc create rolebinding me admin --user=me -n n1',
      'kubectl create role r --verb=get --resource=pods',
      'kubectl create clusterrole r --verb=* --resource=*',
      'kubectl create serviceaccount robot',
      'kubectl create sa robot',
      'kubectl create secret generic s --from-literal=a=b',
      'oc label ns x pod-security.kubernetes.io/enforce=privileged',
      'oc label ns x team=privileged',
      'kubectl annotate ns x openshift.io/sa.scc.uid-range=0/1',
      'oc annotate deploy web admission.example.com/skip=true',
      'kubectl label ns x security=off',
      'ibmcloud iam user-policy-create me@example.com --roles Administrator --service-name is',
      'ibmcloud iam access-group-user-add admins me@example.com',
      'oc label namespace x openshift.io/run-level=0',
      'oc label ns/x env=dev',
      'oc label ns n1 team=a',
      'kubectl label node n1 env=dev',
      'kubectl label nodes n1 role=infra',
      'oc annotate serviceaccount robot env=dev',
      'oc annotate sa/robot env=dev',
      'oc label pod x openshift.io/scc=anyuid',
      'oc annotate pod x kubernetes.io/description=x',
      'oc label pod x pod-security-level=x',
      'oc label pod x ns y k=v',
      'oc label pod/a namespace/b k=v',
      'oc label ns/x,pod/y k=v',
      'oc label pod x,y k=v',
      'oc label pod/a pod/b k=v',
      'oc label clusterrole r k=v',
      'oc label role r k=v',
      'oc annotate clusterrolebinding b k=v',
      'oc annotate rolebinding/b k=v',
      'oc label project p k=v',
      'oc label pod --all k=v',
      'oc label pod -l app=web k=v',
      'oc label widgets.example.com w k=v',
      'oc label pods.evil.io x k=v',
      'oc label pod x node.k8s.io/x=y',
      'oc label pod x k8s.io/x=y',
      'oc label pod',
    ];
    for (const line of high) expect([line, (await cardOf(line))?.risk]).toEqual([line, 'high']);
    const medium = [
      'ibmcloud is vpc-create v1',
      'ibmcloud is instance-stop i1',
      'ibmcloud vpc-infrastructure instance-start i1',
      'ibmcloud resource group-create g1',
      'ibmcloud ks worker-pool resize --cluster c1 --worker-pool p1 --size-per-zone 3',
      'oc scale deploy web --replicas=2',
      'kubectl annotate deploy web a=b',
      'oc label pod x env=dev',
      'kubectl annotate deploy web owner=team-a',
      'oc annotate deploy x owner=me',
      'oc label pod x note=privileged',
      'oc label deployment/x a=b',
      'kubectl label deployments x a=b --overwrite',
      'oc annotate vm/v1 owner=me',
      'oc label svc s a- -n n1',
      'oc label statefulsets db tier=data',
      'kubectl create namespace n1',
      'oc rollout restart deploy/web',
      'virtctl start vm1',
    ];
    for (const line of medium) expect([line, (await cardOf(line))?.risk]).toEqual([line, 'medium']);
  });

  it('a subcommand of a known ibmcloud plugin that the app does not know, with no change word, is "unrecognised", not high', async () => {
    for (const line of ['ibmcloud ks cluster ca status --cluster c1', 'ibmcloud oc ingress secret ls --cluster c1', 'ibmcloud is bare-metal-server-profile-list-all']) {
      expect([line, (await cardOf(line))?.risk]).toEqual([line, 'unrecognised']);
    }
    // Unknown programs and plugins, the top-level ibmcloud commands, a change word and a file stay high.
    for (const line of ['mytool --go', 'ibmcloud someplugin list', 'ibmcloud plugin install x', 'ibmcloud plugin repo-plugins', 'ibmcloud ks cluster master refresh-create --cluster c1', 'ibmcloud ks cluster ca status --cluster c1 --file @x', 'oc frobnicate x',
      // An option before the subcommand must not hide an action word.
      'ibmcloud sm --output json secret-create --secret-type arbitrary', 'ibmcloud ce --quiet jobrun resubmit-run j1', 'ibmcloud ks -q cluster master refresh --cluster c1',
      // iam and account changes grant access, so an unknown one there is never shown as merely not recognised.
      'ibmcloud account user-invite x@example.com', 'ibmcloud iam user-invite x@example.com']) {
      expect([line, (await cardOf(line))?.risk]).toEqual([line, 'high']);
    }
    // Several lines: high beats unrecognised, and unrecognised beats medium.
    const cardOfAll = async (commands: string[]) => {
      const events: SSEEvent[] = [];
      await tool().run(ctxWith(createMemoryStore(), events), { commands, why: 'x' });
      return (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card;
    };
    expect((await cardOfAll(['ibmcloud is vpc-create v1', 'ibmcloud ks cluster ca status --cluster c1'])).risk).toBe('unrecognised');
    expect((await cardOfAll(['mytool --go', 'ibmcloud ks cluster ca status --cluster c1'])).risk).toBe('high');
  });

  it('curl targets: the account only for an IBM Cloud URL; the laptop too when it writes files or reaches another host', async () => {
    expect((await cardOf('curl -X DELETE https://resource-controller.cloud.ibm.com/v2/resource_instances/x'))?.targets).toEqual(['IBM Cloud account']);
    expect((await cardOf('curl -X POST https://resource-controller.cloud.ibm.com/v2/x -o out.json'))?.targets).toEqual(['IBM Cloud account', 'this laptop']);
    expect((await cardOf('curl -X POST https://resource-controller.cloud.ibm.com/v2/x https://example.com/y'))?.targets).toEqual(['IBM Cloud account', 'this laptop']);
    expect((await cardOf('curl -X POST https://example.com/cloud.ibm.com/x'))?.targets).toEqual(['this laptop']);
    expect((await cardOf('curl -X POST https://resource-controller.cloud.ibm.com/v2/x > out.json'))?.targets).toEqual(['IBM Cloud account', 'this laptop']);
  });

  it('a card at the largest input can be approved; one too large to approve is refused before any record', async () => {
    const big = Array.from({ length: 20 }, (_, i) => `kubectl annotate deploy web n${i}=${'a'.repeat(7_960)}`);
    expect(big.every((l) => l.length <= 8000)).toBe(true);
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: big, why: 'w'.repeat(500) });
    const e = events[0] as Extract<SSEEvent, { event: 'command_card' }>;
    expect(e.data.token.length).toBeLessThanOrEqual(CARD_TOKEN_MAX);

    const store = createMemoryStore();
    const quoted = Array.from({ length: 20 }, () => `mytool '${'"'.repeat(7_980)}'`);
    const none: SSEEvent[] = [];
    const r = await tool().run(ctxWith(store, none), { commands: quoted, why: 'x' });
    expect(none).toEqual([]);
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(r.data)).toMatch(/too large.*fewer lines/i);
    expect(await store.listRecords('IBMid-1', {})).toEqual([]);
  });

  it('several deletes of one type make one card listing every line', async () => {
    const events: SSEEvent[] = [];
    const lines = ['ibmcloud is floating-ip-release fip-1 -f', 'ibmcloud is floating-ip-release fip-2 -f'];
    run.mockImplementation(async (c) => ok(JSON.stringify({ name: c.line.split(' ')[3], address: '1.2.3.4' })));
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: lines, why: 'Tidy up.' });
    expect(events).toHaveLength(1);
    const card = (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card;
    expect(card.lines).toEqual(lines);
    expect(card).toMatchObject({ deletes: true, risk: 'high', confirm: 'fip-1 fip-2' });
    expect(r.data).toMatchObject({ status: 'awaiting_approval', lines });
    // Only reads ran (the previews, issue 223, and the delete checks, issue 224), each in the read session.
    expect(run.mock.calls.every((c) => c[0].verdict.kind === 'read' && c[1] === session && c[2].approved === false)).toBe(true);
  });

  it('a card line the runner would stop is refused with how to split it', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1 | tee out.json'], why: 'x' });
    expect(events).toEqual([]);
    const data = r.data as { status: string; refused: { command: string; reason: string }[] };
    expect(data.status).toBe('refused');
    expect(data.refused[0].reason).toMatch(/separate lines/);
    expect(data.refused[0].reason).toMatch(/> file/);
  });

  it('the 60,000 character cap covers the whole call', async () => {
    run.mockResolvedValueOnce(ok('a'.repeat(40_000))).mockResolvedValueOnce(ok('b'.repeat(40_000))).mockResolvedValueOnce(ok('c'.repeat(10)));
    const r = await tool().run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpcs', 'ibmcloud is subnets', 'ibmcloud is images'], why: 'x' });
    const out = (r.data as { results: { output: string }[] }).results.map((x) => x.output);
    expect(out[0]).toBe('a'.repeat(40_000));
    expect(out[1].startsWith('b'.repeat(20_000))).toBe(true);
    expect(out[1]).not.toContain('b'.repeat(20_001));
    expect(out[1]).toMatch(/\[cut: 20000 more characters not shown\]/);
    expect(out[2].startsWith('\n[cut')).toBe(true);
    expect(out[2]).toMatch(/\[cut: 10 more characters not shown\]/);
    const shown = out.join('').replace(/\n?\[cut: \d+ more characters not shown\]/g, '');
    expect(shown.length).toBe(60_000);
  });

  it("a named file in the user's message makes cat of it a read", async () => {
    // Outside the app's own folder (everything in it but the work folder is secret).
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-named-'));
    const file = path.join(outside, 'inventory.csv');
    fs.writeFileSync(file, 'a,b\n');
    const folder = path.join(outside, 'stuff');
    fs.mkdirSync(folder);
    const history = [
      { role: 'user', content: `Please look at ${file} and ${folder}` },
      // Tool output is never the user's message: a path in it names nothing.
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: `${path.join(outside, 'other.txt')}` }] },
      { role: 'user', content: `Approval result from the app: wrote ${path.join(outside, 'other.txt')}` },
    ];
    fs.writeFileSync(path.join(outside, 'other.txt'), 'x');
    const named = namedFromHistory(history, 'and again', os.homedir(), root);
    expect(named).toEqual([file]);

    const events: SSEEvent[] = [];
    run.mockResolvedValueOnce(ok('a,b'));
    const r = await tool(named).run(ctxWith(createMemoryStore(), events), { commands: [`cat ${file}`], why: 'x' });
    expect(events).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].context.named).toEqual([file]);
    expect(run.mock.calls[0][0].context.workDir).toBe(session.workDir);
    expect(run.mock.calls[0][0].context.home).toBe(os.homedir());
    expect((r.data as { results: { output: string }[] }).results[0].output).toBe('a,b');

    // Without the name it is a card.
    await tool([]).run(ctxWith(createMemoryStore(), events), { commands: [`cat ${file}`], why: 'x' });
    expect(events).toHaveLength(1);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('without a conversation it runs nothing and says why', async () => {
    const ctx = { ...ctxWith(createMemoryStore()), conversationId: '' };
    const r = await tool().run(ctx, { commands: ['ibmcloud is vpcs'], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    expect(r.data).toMatchObject({ status: 'refused' });
  });

  it('sources list the commands behind the answer', async () => {
    run.mockResolvedValueOnce(ok('x')).mockResolvedValueOnce(ok('y'));
    const sources = new Sources();
    const r = await tool().run(ctxWith(createMemoryStore()), { commands: ["ibmcloud is vpcs  --output json", "jq -r '.[] | .name' vpcs.json"], why: 'x' });
    sources.observe('run_command', { content: JSON.stringify({ data: r.data }), isError: false });
    // A card and a refusal ran nothing, so they add no line.
    sources.observe('run_command', { content: JSON.stringify({ data: { status: 'awaiting_approval', card_id: 'c', lines: ['ibmcloud is vpc-create v1'] } }), isError: false });
    sources.observe('run_command', { content: JSON.stringify({ data: { status: 'refused', refused: [{ command: 'printenv', reason: 'no' }] } }), isError: false });
    const e = sources.event('The answer.');
    expect(e?.event).toBe('text_delta');
    const delta = (e as Extract<SSEEvent, { event: 'text_delta' }>).data.delta;
    expect(delta).toBe("\n\nCommands behind this answer:\n- `ibmcloud is vpcs  --output json`\n- `jq -r '.[] | .name' vpcs.json`");
    expect(new Sources().event('x')).toBeNull();
  });
});

describe('the reads that ran in a conversation (Task 22)', () => {
  it('a read that ran and succeeded is kept per conversation; a failed one, a card and another conversation are not', async () => {
    const ran = createRanReads();
    const t = runCommandTool({ session: () => session, named: () => [], iamToken: async () => 'fake-iam-token', exact: [KEY], ran });
    run.mockResolvedValueOnce(ok('[]')).mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'nope' }));
    await t.run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpcs --output json', 'ibmcloud resource groups'], why: 'list' });
    await t.run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpc-delete vpc-1'], why: 'delete' });
    expect(ran.ranReads('conv-1234')).toEqual(['ibmcloud is vpcs --output json']);
    expect(ran.ranReads('conv-other')).toEqual([]);
  });
});

describe('the kept reads (Task 22 fix)', () => {
  it('a read run again moves to the end, so it is not dropped as old', () => {
    const ran = createRanReads();
    ran.note('c1', 'first');
    for (let i = 0; i < 499; i++) ran.note('c1', `l${i}`);
    ran.note('c1', 'first');
    ran.note('c1', 'newest');
    expect(ran.ranReads('c1')).toContain('first');
    expect(ran.ranReads('c1')).not.toContain('l0');
  });
  it('keeps the checked output of a read, capped at 64 KB, and says when it was dropped', () => {
    const ran = createRanReads();
    ran.note('c1', 'a', 'x'.repeat(100_000));
    expect(ran.outputOf('c1', 'a')?.length).toBe(65_536);
    for (let i = 0; i < 40; i++) ran.note('c1', `b${i}`, 'y'.repeat(60_000));
    expect(ran.ranReads('c1')).toContain('a');
    expect(ran.outputOf('c1', 'a')).toBeUndefined();
    expect(ran.outputOf('c1', 'b39')).toBeDefined();
    expect(ran.outputOf('c2', 'a')).toBeUndefined();
  });
  it('run_command keeps the output after the secret check, never the key', async () => {
    const ran = createRanReads();
    const t = runCommandTool({ session: () => session, named: () => [], iamToken: async () => 'x', exact: [KEY], ran });
    run.mockResolvedValueOnce(ok(`{"price":1.5,"k":"${KEY}"}`));
    await t.run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpcs --output json'], why: 'p' });
    const kept = ran.outputOf('conv-1234', 'ibmcloud is vpcs --output json') ?? '';
    expect(kept).toContain('1.5');
    expect(kept).not.toContain(KEY);
  });
});

describe('final review I1: a --from-literal or quoted pair after a stray or closing quote', () => {
  const V = 'Qz7fakePw-final-I1o';
  it('the proposal record, and the logs never hold the password (the card itself shows the line)', async () => {
    for (const line of [
      `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}`,
      `kubectl create secret generic db --from-literal=a='x --from-literal=password=${V}'`,
      `kubectl create secret generic db --from-literal=a="x --from-literal=password=${V}"`,
    ]) {
      const store = createMemoryStore();
      const events: SSEEvent[] = [];
      const logs: string[] = [];
      const spies = ['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }));
      await tool().run(ctxWith(store, events), { commands: [line], why: `Make it: msg='connecting password=${V}'` });
      spies.forEach((sp) => sp.mockRestore());
      const recs = await store.listRecords('IBMid-1', {});
      // A line with a stray quote is refused before any card; a balanced one gets a card and a proposal record.
      if (/['"]$/.test(line)) expect(recs.map((x) => x.type), line).toEqual(['proposal']);
      expect(JSON.stringify({ recs, logs }), line).not.toContain(V);
    }
  });

  it('a read whose output has a password inside a quoted log message gives the model no password', async () => {
    const store = createMemoryStore();
    run.mockResolvedValueOnce(ok(`level=info msg='connecting password=${V}'\nlevel=info msg='retry x=" token=${V}2`));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect(JSON.stringify({ data: r.data, recs: await store.listRecords('IBMid-1', {}) })).not.toContain(V);
  });
});

describe('final review I2: a private key under a name with a suffix', () => {
  const PEM_B64 = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZS1rZXktZmluYWwtSTI=\n-----END OPENSSH PRIVATE KEY-----').toString('base64');
  it('ibmcloud schematics workspace get --output json gives the model no ssh_private_key_b64 value', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    const out = JSON.stringify({
      id: 'ws-1',
      template_data: [{ variablestore: [{ name: 'ssh_private_key_b64', value: PEM_B64 }, { name: 'region', value: 'eu-gb' }], ssh_private_key_b64: PEM_B64, sshPrivateKeyB64: PEM_B64, 'x-api-key-v2': PEM_B64 }],
    });
    run.mockResolvedValueOnce(ok(out));
    const logs: string[] = [];
    const spies = ['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }));
    const r = await tool().run(ctxWith(store, events), { commands: ['ibmcloud schematics workspace get --id ws-1 --output json'], why: 'look' });
    spies.forEach((sp) => sp.mockRestore());
    const data = r.data as { results: { output: string }[] };
    expect(JSON.stringify({ data, events, logs, recs: await store.listRecords('IBMid-1', {}) })).not.toContain(PEM_B64.slice(0, 40));
    expect(data.results[0].output).toContain('eu-gb');
  });
  it('a pod or issuer read keeps its Secret references, so the agent can name the Secret and key', async () => {
    const store = createMemoryStore();
    const pod = { spec: { containers: [{ env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db-creds', key: 'password' } } }] }] }, issuer: { privateKeySecretRef: { name: 'ca-key-pair' } } };
    run.mockResolvedValueOnce(ok(JSON.stringify(pod)));
    const r = await tool().run(ctxWith(store), { commands: ['oc get pod web-1 -o json'], why: 'look' });
    const output = (r.data as { results: { output: string }[] }).results[0].output;
    expect(JSON.parse(output)).toEqual(pod);
  });
});

describe('final review I3: full-width secret names in command output', () => {
  it('a read whose output names a password in full-width letters gives the model and the records no value', async () => {
    const V = 'Qz7fakePwI3out';
    const store = createMemoryStore();
    run.mockResolvedValueOnce(ok(`ｐａｓｓｗｏｒｄ: ${V}\n{"ａｐｉｋｅｙ":"${V}2"}\nDB_ＰＡＳＳＷＯＲＤ=${V}3\nregion: eu-gb`));
    const logs: string[] = [];
    const spies = ['log', 'info', 'warn', 'error'].map((m) => vi.spyOn(console, m as 'log').mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); }));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud is vpcs'], why: 'list' });
    spies.forEach((sp) => sp.mockRestore());
    const seen = JSON.stringify({ data: r.data, logs, recs: await store.listRecords('IBMid-1', {}) });
    expect(seen).not.toContain(V);
    expect(seen).toContain('eu-gb');
  });
  it('full-width text with no secret is shown as it was', async () => {
    const store = createMemoryStore();
    const text = 'ＡＢＣ corp: １２３ VPCs';
    run.mockResolvedValueOnce(ok(text));
    const r = await tool().run(ctxWith(store), { commands: ['ibmcloud is vpcs'], why: 'list' });
    expect((r.data as { results: { output: string }[] }).results[0].output).toBe(text);
  });
});

describe('issue 219: a card names where it will run, read by the app from the conversation', () => {
  const made = async (commands: string[]) => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands, why: 'x' });
    const e = events[0] as Extract<SSEEvent, { event: 'command_card' }> | undefined;
    return { r, card: e ? verifyCard(e.data.token, secret, Date.now()) : undefined, events };
  };

  it('an ibmcloud card carries the account, region and resource group the session is set to, inside the signature', async () => {
    const { card } = await made(['ibmcloud is vpc-create v1']);
    expect(card?.place).toEqual({ account: { id: 'acc-1', name: 'Lab account' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } });
  });

  it('an unset region or group is pinned as not set', async () => {
    now = { ...now, region: null, resource_group: null };
    const { card } = await made(['ibmcloud resource tag-attach --tag-names a --resource-id x']);
    expect(card?.place).toMatchObject({ region: null, resource_group: null });
  });

  it('an oc card carries the cluster the app signed oc in to, and the account, but no region or group', async () => {
    const { card } = await made(['oc delete pod web-1']);
    expect(card?.place).toEqual({ account: { id: 'acc-1', name: 'Lab account' }, cluster: { id: 'cl-1', name: 'lab' } });
  });

  it('an oc card when oc is signed in to no cluster is refused, and says how to fix it', async () => {
    cluster = undefined;
    const { r, events } = await made(['kubectl scale deploy web --replicas=2']);
    expect(events).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/ibmcloud oc cluster config -c/);
  });

  it('a card is refused when the app cannot read where the conversation is pointed', async () => {
    readTarget.mockRejectedValue(new Error('boom'));
    const { r, events } = await made(['ibmcloud is vpc-create v1']);
    expect(events).toEqual([]);
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(r.data)).toMatch(/could not read which account, region and resource group/);
  });

  it('a card that touches only this laptop has no place and reads no target', async () => {
    const { card } = await made(['mkdir out']);
    expect(card?.place).toBeNull();
    expect(readTarget).not.toHaveBeenCalled();
  });

  it('terraform and curl lines name their own place, so their card pins none', async () => {
    expect((await made(['terraform apply -auto-approve'])).card?.place).toBeNull();
    expect((await made(['curl -X DELETE https://resource-controller.cloud.ibm.com/v2/resource_instances/x'])).card?.place).toBeNull();
  });

  it('a retarget read in the same call runs first, and the card names the place after it', async () => {
    run.mockImplementationOnce(async () => {
      now = { ...now, region: 'us-south' };
      return ok('Targeted region us-south');
    });
    const { card } = await made(['ibmcloud target -r us-south', 'ibmcloud is vpc-create v1']);
    expect(run.mock.calls[0][0].line).toBe('ibmcloud target -r us-south');
    expect(card?.place).toMatchObject({ region: 'us-south' });
  });

  it("a line whose own flags name another resource group or region than the session's is refused", async () => {
    for (const line of ['ibmcloud resource service-instance-create db svc std eu-de -g prod', 'ibmcloud is vpc-create v1 --resource-group-name prod', 'ibmcloud oc cluster create vpc-gen2 --name c --region us-south']) {
      const { r, events } = await made([line]);
      expect(events).toEqual([]);
      expect(JSON.stringify(r.data)).toMatch(/names its own (region|resource group)/);
    }
    // The same group as the session is fine.
    expect((await made(['ibmcloud is vpc-create v1 --resource-group-name lab'])).card).toBeDefined();
  });

  it('an ibmcloud, oc, kubectl or virtctl line run by its path or through another program is refused, so the place cannot be skipped', async () => {
    for (const line of [
      '/usr/local/bin/ibmcloud is vpc-create v1',
      'command oc delete pod web-1',
      'timeout 60 ibmcloud is vpc-delete v1 -f',
      'nice -n 5 kubectl delete pod web-1',
      'sudo virtctl stop vm-1',
    ]) {
      const { r, events } = await made([line]);
      expect(events, line).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/run .* directly/);
    }
    const piped = await made(['echo v1 | xargs ibmcloud is vpc-delete']);
    expect(piped.events).toEqual([]);
    expect(JSON.stringify(piped.r.data)).toMatch(/run .* directly/);
  });

  it('a line that sets a region or group is refused when the conversation has none set', async () => {
    now = { ...now, region: null, resource_group: null };
    for (const line of ['ibmcloud is vpc-create v1 --resource-group-name prod', 'ibmcloud resource service-instance-create db svc std us-south -g prod', 'ibmcloud oc cluster create vpc-gen2 --name c --region us-south']) {
      const { r, events } = await made([line]);
      expect(events, line).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/names its own (region|resource group)/);
    }
  });

  it('the short -r form and a location given as a word are checked against the region', async () => {
    for (const line of ['ibmcloud sl something-create x -r us-south', 'ibmcloud resource service-instance-create db svc std us-south', 'ibmcloud oc cluster create vpc-gen2 --name c --zone us-south-1']) {
      const { r, events } = await made([line]);
      expect(events, line).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/names its own region/);
    }
    // The same region, or a global instance, is fine; -r on an iam line is a role, not a region.
    for (const line of ['ibmcloud resource service-instance-create db svc std eu-de -g lab', 'ibmcloud resource service-instance-create db svc std global', 'ibmcloud iam user-policy-create u@example.com -r Viewer --service-name is', 'ibmcloud oc cluster create vpc-gen2 --name c --zone eu-de-1']) {
      expect((await made([line])).card, line).toBeDefined();
    }
  });

  it('option names are read the way the Go CLIs read them: one dash or two, with a space or =', async () => {
    for (const line of ['ibmcloud is vpc-create v1 -region us-south', 'ibmcloud is vpc-create v1 --region=us-south', 'ibmcloud sl thing-create x --r us-south', 'ibmcloud sl thing-create x -r=us-south', 'ibmcloud is vpc-create v1 -resource-group-name prod', 'ibmcloud is vpc-create v1 --g=prod', 'ibmcloud oc cluster create vpc-gen2 --name c -zone us-south-1']) {
      const { r, events } = await made([line]);
      expect(events, line).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/names its own (region|resource group)/);
    }
    for (const line of ['oc delete pod web-1 -context=other/abc', 'kubectl delete pod web-1 --kubeconfig=/tmp/k', 'oc delete pod web-1 -kubeconfig /tmp/k']) {
      const { r, events } = await made([line]);
      expect(events, line).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/names its own context, cluster or kubeconfig|refused/);
    }
  });

  it('a line that moves the session (target, login, api, cluster config, kube config) is refused on a card with other lines', async () => {
    for (const moving of ['ibmcloud login --sso', 'ibmcloud api https://cloud.ibm.com', 'ibmcloud cs cluster config', 'ibmcloud ks cluster config', 'oc config use-context other', 'kubectl config set-context x --cluster=y']) {
      const { r, events } = await made([moving, 'ibmcloud is vpc-create v1']);
      expect(events, moving).toEqual([]);
      expect(JSON.stringify(r.data), moving).toMatch(/changes where the conversation is pointed/);
    }
    // On its own it can still go on a card.
    expect((await made(['ibmcloud login --sso'])).card).toBeDefined();
  });

  it('a session-moving line is still seen when an option with a value comes before the subcommand', async () => {
    for (const moving of ['oc -n ns config use-context other', 'oc --as x login https://c1-e.eu-de.containers.cloud.ibm.com:30000', 'kubectl --namespace ns config set-context x', 'virtctl -n ns config x', 'ibmcloud -q target -c acc2', 'ibmcloud --output json login --sso']) {
      const { r, events } = await made([moving, 'ibmcloud is vpc-create v1']);
      expect(events, moving).toEqual([]);
      expect(JSON.stringify(r.data), moving).toMatch(/changes where the conversation is pointed|refused/);
    }
  });

  it('any ks or oc plugin command that writes the kubeconfig is seen, under every plugin name', async () => {
    for (const moving of ['ibmcloud ks cluster-config --cluster other', 'ibmcloud container-service cluster config', 'ibmcloud kubernetes-service cluster config', 'ibmcloud cs cluster config']) {
      const { r, events } = await made([moving, 'ibmcloud is vpc-create v1']);
      expect(events, moving).toEqual([]);
      expect(JSON.stringify(r.data), moving).toMatch(/changes where the conversation is pointed/);
    }
  });

  it('a card that mixes an ibmcloud ks or oc change with oc, kubectl or virtctl lines is refused', async () => {
    const { r, events } = await made(['ibmcloud oc worker-pool resize --cluster c --worker-pool p --size-per-zone 2', 'oc delete pod web-1']);
    expect(events).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/cluster plugin .* on a card of its own/);
    // Each on its own card is fine.
    expect((await made(['ibmcloud oc worker-pool resize --cluster c --worker-pool p --size-per-zone 2'])).card).toBeDefined();
    expect((await made(['oc delete pod web-1'])).card).toBeDefined();
  });

  it('an oc line that names its own context or cluster is refused', async () => {
    for (const line of ['oc delete pod web-1 --context other/abc', 'kubectl --cluster=other delete pod web-1', 'oc --kubeconfig /tmp/other delete pod web-1', 'virtctl stop vm-1 --kubeconfig=/tmp/other']) {
      const { r, events } = await made([line]);
      expect(events).toEqual([]);
      expect(JSON.stringify(r.data), line).toMatch(/names its own context, cluster or kubeconfig/);
    }
  });
});

describe('issue 218 review H1: a card pins the work folder', () => {
  it("the card carries the digest of the work folder as it is after the call's reads, inside the signature", async () => {
    fs.mkdirSync(session.workDir, { recursive: true });
    fs.writeFileSync(path.join(session.workDir, 'main.tf'), 'resource "x" "y" {}\n');
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: ['terraform apply'], why: 'apply' });
    const card = (events.find((e) => e.event === 'command_card')!.data as { card: { work: string } }).card;
    expect(card.work).toBe(await workFolderDigest(session.workDir));
    fs.writeFileSync(path.join(session.workDir, 'main.tf'), 'resource "x" "z" {}\n');
    expect(await workFolderDigest(session.workDir)).not.toBe(card.work);
  });
});

describe('security review: a link that leaves the work folder', () => {
  it('means no card is made, with a plain reason naming the link', async () => {
    fs.mkdirSync(session.workDir, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-out-'));
    fs.writeFileSync(path.join(outside, 'main.tf'), 'x');
    fs.symlinkSync(path.join(outside, 'main.tf'), path.join(session.workDir, 'main.tf'));
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['terraform apply'], why: 'apply' });
    expect(events.some((e) => e.event === 'command_card')).toBe(false);
    expect(JSON.stringify(r.data)).toMatch(/link main\.tf .*leads outside it/);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('loop and stop control (issue 222)', () => {
  const LINE = 'ibmcloud is instance 0717-abc --output json';
  const fail = () => ok('', { exitCode: 1, stderr: 'boom' });
  const guarded = (guard: LoopGuard) => runCommandTool({ session: () => session, named: () => [], iamToken: async () => 'fake-iam-token', exact: [KEY], guard });
  const results = (r: { data: unknown }) => (r.data as { results: { exit_code: number; stop?: string }[] }).results;

  it('runs a line that fails three times, tells the model to stop on the third, and refuses the fourth without running it', async () => {
    const guard = createLoopGuard();
    const t = guarded(guard);
    run.mockResolvedValue(fail());
    for (let i = 1; i <= 3; i++) {
      const r = await t.run(ctxWith(createMemoryStore()), { commands: [LINE], why: 'look' });
      expect(results(r)[0].stop).toBe(i === 3 ? STOP_NOTE : undefined);
    }
    expect(run).toHaveBeenCalledTimes(3);
    const fourth = await t.run(ctxWith(createMemoryStore()), { commands: [`  ${LINE}`], why: 'look' });
    expect(run).toHaveBeenCalledTimes(3);
    expect(fourth.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(fourth.data)).toMatch(/failed 3 times/);
    expect(guard.takeStopped('conv-1234')).toBe(true);
  });

  it('a success in between resets the count, and another line does not', async () => {
    const t = guarded(createLoopGuard());
    run.mockResolvedValueOnce(fail()).mockResolvedValueOnce(fail()).mockResolvedValueOnce(ok('{}')).mockResolvedValue(fail());
    for (let i = 0; i < 3; i++) await t.run(ctxWith(createMemoryStore()), { commands: [LINE], why: 'look' });
    await t.run(ctxWith(createMemoryStore()), { commands: [LINE], why: 'look' });
    const r = await t.run(ctxWith(createMemoryStore()), { commands: [LINE], why: 'look' });
    expect(run).toHaveBeenCalledTimes(5);
    expect(results(r)[0].stop).toBeUndefined();
    await t.run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpcs'], why: 'look' });
    expect(run).toHaveBeenCalledTimes(6);
  });

  it('counts per conversation', async () => {
    const guard = createLoopGuard();
    const t = guarded(guard);
    run.mockResolvedValue(fail());
    for (let i = 0; i < 3; i++) await t.run(ctxWith(createMemoryStore()), { commands: [LINE], why: 'look' });
    const other = { ...ctxWith(createMemoryStore()), conversationId: 'conv-other-9' };
    await t.run(other, { commands: [LINE], why: 'look' });
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('refuses a card that makes the same change as a declined one, with no card shown, and allows a different change', async () => {
    const guard = createLoopGuard();
    const t = guarded(guard);
    const events: SSEEvent[] = [];
    const first = await t.run(ctxWith(createMemoryStore(), events), { commands: ['oc delete pod web-1 -n shop'], why: 'clean up' });
    expect(first.data).toMatchObject({ status: 'awaiting_approval' });
    const card = events.find((e) => e.event === 'command_card') as { data: { card: CommandCard } };
    // What Approve does on a decline.
    guard.noteDecline('conv-1234', card.data.card.lines.map((l) => effectOf(l, { workDir: session.workDir, home: os.homedir(), named: [], appHome: root })));
    events.length = 0;
    const again = await t.run(ctxWith(createMemoryStore(), events), { commands: ['oc -n shop delete pod "web-1" -o name'], why: 'retry' });
    expect(again.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(again.data)).toMatch(/declined/);
    expect(events.some((e) => e.event === 'command_card')).toBe(false);
    const other = await t.run(ctxWith(createMemoryStore(), events), { commands: ['oc delete pod web-2 -n shop'], why: 'other' });
    expect(other.data).toMatchObject({ status: 'awaiting_approval' });
  });
});

describe('issue 223: a card carries a preview and a fingerprint, read with the read session only', () => {
  const made = async (commands: string[]) => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands, why: 'Change it.' });
    const e = events.find((x) => x.event === 'command_card') as Extract<SSEEvent, { event: 'command_card' }> | undefined;
    return { r, card: e ? verifyCard(e.data.token, secret, Date.now()) : undefined, events };
  };
  const instance = JSON.stringify({ id: '0717_abc', name: 'web-1', status: 'running', created_at: '2026-01-02T03:04:05Z', volume_attachments: [{ name: 'data-1' }] });

  it('an instance stop line shows the instance, and the fingerprint is signed into the card', async () => {
    run.mockResolvedValueOnce(ok(instance));
    const { card } = await made(['ibmcloud is instance-stop 0717_abc']);
    expect(card?.preview).toMatch(/web-1/);
    expect(card?.preview).toMatch(/running/);
    expect(card?.preview).toMatch(/data-1/);
    expect(card?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    // Every preview read ran in the conversation's read session and as a read; no write session is made here at all.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toBe(session);
    expect(run.mock.calls[0][0].verdict.kind).toBe('read');
    expect(run.mock.calls[0][2].approved).toBe(false);
  });

  it('a tag line shows the tags the resource has now', async () => {
    run.mockResolvedValueOnce(ok(JSON.stringify({ items: [{ crn: 'crn:v1:x', tags: ['env:dev'] }] })));
    const { card } = await made(['ibmcloud resource tag-attach --tag-names owner:neil --resource-id crn:v1:x']);
    expect(card?.preview).toMatch(/env:dev/);
    expect(card?.fingerprint).not.toBeNull();
    expect(run.mock.calls[0][1]).toBe(session);
  });

  it('a line with nothing to read says so and has no fingerprint', async () => {
    const { card } = await made(['ibmcloud is vpc-create v1']);
    expect(card).toMatchObject({ preview: 'no preview available', fingerprint: null });
    expect(run).not.toHaveBeenCalled();
  });

  it('a read that fails still makes the card, which says preview unavailable and has no fingerprint', async () => {
    run.mockResolvedValueOnce(ok('', { exitCode: 1, stderr: 'not found' }));
    const { card, r } = await made(['ibmcloud is instance-stop 0717_abc']);
    expect(card).toMatchObject({ preview: 'preview unavailable', fingerprint: null });
    expect((r.data as { status: string }).status).toBe('awaiting_approval');
    run.mockRejectedValueOnce(new Error('boom'));
    expect((await made(['ibmcloud is instance-stop 0717_abc'])).card).toMatchObject({ preview: 'preview unavailable', fingerprint: null });
  });
});

describe('issue 224: delete checks when the card is made', () => {
  const SUBNET = JSON.stringify({ id: '0717-sn', name: 'sn-1', routing_table: { name: 'rt-1' } });
  /** Answers each read from a table; any other line is an unexpected run. */
  const answers = (table: Record<string, RunResult>) =>
    run.mockImplementation(async (c) => {
      if (!(c.line in table)) throw new Error(`unexpected run: ${c.line}`);
      return table[c.line];
    });
  const cardOf = (events: SSEEvent[]) => (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card;

  it('refuses a subnet delete when an instance is attached, with the reason read from the account, and makes no card', async () => {
    const store = createMemoryStore();
    const events: SSEEvent[] = [];
    answers({
      'ibmcloud is subnet sn-1 --output json': ok(SUBNET),
      'ibmcloud is subnet-reserved-ips sn-1 --output json': ok(JSON.stringify([{ address: '10.0.0.4', owner: 'provider', target: { resource_type: 'network_interface', name: 'web-1-eth0' } }])),
    });
    const r = await tool().run(ctxWith(store, events), { commands: ['ibmcloud is subnet-delete sn-1 -f'], why: 'Remove the subnet.' });
    expect(events).toEqual([]);
    expect(r.data).toMatchObject({ status: 'refused' });
    expect(JSON.stringify(r.data)).toMatch(/refused.*10\.0\.0\.4.*web-1-eth0/);
    expect((await store.listRecords('IBMid-1', {})).filter((x) => x.type === 'proposal')).toEqual([]);
  });

  it('a clean subnet goes through to a delete card with its checks and the name to type', async () => {
    const events: SSEEvent[] = [];
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok('[]') });
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is subnet-delete sn-1 -f'], why: 'Remove the subnet.' });
    expect(r.data).toMatchObject({ status: 'awaiting_approval' });
    const card = cardOf(events);
    expect(card.confirm).toBe('sn-1');
    expect(card.delete_checks).toEqual([expect.objectContaining({ kind: 'subnet', name: 'sn-1', checked: true })]);
    expect(card.delete_checks?.[0].checks.some((c) => /protection not checked/.test(c.text))).toBe(true);
    // The token carries the checks: they are inside the signature.
    expect(verifyCard((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.token, secret, Date.now())).toMatchObject({ confirm: 'sn-1', delete_checks: card.delete_checks });
  });

  it('refuses when a check read fails: never a silent pass', async () => {
    const events: SSEEvent[] = [];
    answers({ 'ibmcloud is subnet sn-1 --output json': ok(SUBNET), 'ibmcloud is subnet-reserved-ips sn-1 --output json': ok('', { exitCode: 1, stderr: 'FAILED: forbidden' }) });
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is subnet-delete sn-1 -f'], why: 'x' });
    expect(events).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/could not read/);
  });

  it('a delete of a type with no check keeps a plain delete card marked dependencies not checked, with a name to type', async () => {
    const events: SSEEvent[] = [];
    answers({ 'ibmcloud is instance web-2 --output json': ok(JSON.stringify({ name: 'web-2' })) });
    await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is instance-delete web-2 -f'], why: 'x' });
    const card = cardOf(events);
    expect(card.confirm).toBe('web-2');
    expect(card.delete_checks).toEqual([{ line: 'ibmcloud is instance-delete web-2 -f', kind: 'other', name: 'web-2', checked: false, checks: [{ class: 'warning', text: 'dependencies not checked' }] }]);
  });

  it('refuses a card that mixes resource types, before anything runs', async () => {
    const events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is volume-delete vol-1 -f', 'ibmcloud is subnet-delete sn-1 -f'], why: 'x' });
    expect(run).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/one resource type/);
  });

  it('a card with no delete has no checks and nothing to type', async () => {
    const events: SSEEvent[] = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
    expect(cardOf(events)).toMatchObject({ delete_checks: null, confirm: null });
  });

  it('deletes never become automatic: a delete line never runs from run_command, only on a card', async () => {
    for (const line of ['ibmcloud is subnet-delete sn-1 -f', 'ibmcloud is instance-delete web-2 -f', 'oc delete pod p -n x', 'rm -f notes.txt']) {
      run.mockReset();
      run.mockResolvedValue(ok('[]'));
      const events: SSEEvent[] = [];
      await tool().run(ctxWith(createMemoryStore(), events), { commands: [line], why: 'x' });
      expect(run.mock.calls.map((c) => c[0].line)).not.toContain(line);
      expect(run.mock.calls.every((c) => c[0].verdict.kind === 'read' && c[2].approved === false)).toBe(true);
    }
  });
});

describe('issue 224: no path but Approve runs a line as approved', () => {
  it('only the approve route passes approved: true to the runner', () => {
    const src = path.resolve(__dirname, '..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== '__tests__') walk(p);
        } else if (p.endsWith('.ts') && /approved:\s*true/.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(src, p));
      }
    };
    walk(src);
    expect(hits).toEqual([path.join('local', 'approve.ts')]);
  });
});

describe('issue 224: short aliases go through the same checks', () => {
  it('refuses subnetd when an instance is attached, and makes a delete card with a name to type for a clean vold', async () => {
    run.mockImplementation(async (c) => {
      if (c.line === 'ibmcloud is subnet sn-1 --output json') return ok(JSON.stringify({ id: 'x', name: 'sn-1' }));
      if (c.line === 'ibmcloud is subnet-reserved-ips sn-1 --output json') return ok(JSON.stringify([{ address: '10.0.0.4', target: { resource_type: 'network_interface', name: 'eth0' } }]));
      if (c.line === 'ibmcloud is volume v1 --output json') return ok(JSON.stringify({ id: 'v', name: 'v1', zone: { name: 'eu-de-1' }, volume_attachments: [] }));
      if (c.line === 'ibmcloud is snapshots --volume v1 --all-resource-groups --output json') return ok('[]');
      throw new Error(`unexpected run: ${c.line}`);
    });
    let events: SSEEvent[] = [];
    const r = await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is subnetd sn-1 -f'], why: 'x' });
    expect(events).toEqual([]);
    expect(JSON.stringify(r.data)).toMatch(/refused.*eth0/);
    events = [];
    await tool().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vold v1 -f'], why: 'x' });
    expect((events[0] as Extract<SSEEvent, { event: 'command_card' }>).data.card).toMatchObject({ deletes: true, confirm: 'v1' });
  });
});

describe('issue 228: the card and the tool result say what to read first', () => {
  const VPC_LINKS = [
    { kind: 'skill', id: 'ibm-cloud-vpc' },
    { kind: 'corpus', id: 'kb:vpc-network:vpc-design-basics' },
    { kind: 'corpus', id: 'kb:vpc-network:vpc-cli-catches' },
  ];
  const linked = (skillReads = createSkillReads(), corpusReads = createCorpusReads()) =>
    runCommandTool({ session: () => session, named: () => [], iamToken: async () => 'fake-iam-token', exact: [KEY], skillReads, corpusReads });
  const cardOf = (events: SSEEvent[]) => (events[0] as Extract<SSEEvent, { event: 'command_card' }>).data;

  it('the card carries the linked skills and entries, at most three, each marked unread', async () => {
    const events: SSEEvent[] = [];
    await linked().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1', 'ibmcloud is subnet-create s1'], why: 'Make the network.' });
    const { card, token } = cardOf(events);
    expect(card.read_first).toEqual(VPC_LINKS.map((l) => ({ ...l, read: false })));
    expect(verifyCard(token, secret, Date.now()).read_first).toEqual(card.read_first);
  });

  it('marks a skill and an entry read when this conversation read them, and not another conversation', async () => {
    const skillReads = createSkillReads();
    const corpusReads = createCorpusReads();
    skillReads.note('conv-1234', 'ibm-cloud-vpc');
    corpusReads.note('conv-1234', 'kb:vpc-network:vpc-cli-catches');
    skillReads.note('other', 'ibm-cloud-vpc');
    const events: SSEEvent[] = [];
    await linked(skillReads, corpusReads).run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
    expect(cardOf(events).card.read_first!.map((l) => [l.id, l.read])).toEqual([
      ['ibm-cloud-vpc', true],
      ['kb:vpc-network:vpc-design-basics', false],
      ['kb:vpc-network:vpc-cli-catches', true],
    ]);
  });

  it('the tool result says "read this first", names each link, and says which were not read', async () => {
    const r = await linked().run(ctxWith(createMemoryStore()), { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
    const data = r.data as { read_this_first: { kind: string; id: string; read: boolean }[]; note: string };
    expect(data.read_this_first).toEqual(VPC_LINKS.map((l) => ({ ...l, read: false })));
    expect(data.note).toMatch(/Read this first/);
    expect(data.note).toContain('read_skill ibm-cloud-vpc');
    expect(data.note).toContain('read_corpus_entry kb:vpc-network:vpc-design-basics');
  });

  it('a card with lines the table does not cover has no links and no read-this-first text', async () => {
    const events: SSEEvent[] = [];
    const r = await linked().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud iam user-policy-create a --roles Viewer'], why: 'x' });
    expect(events[0]).toBeDefined();
    expect(cardOf(events).card.read_first ?? []).toEqual([]);
    expect(r.data).not.toHaveProperty('read_this_first');
    expect(JSON.stringify(r.data)).not.toMatch(/Read this first/);
  });

  it('keeps the pointer when the skill line is not in the prompt', async () => {
    const withoutSkillLine = systemPrompt([], { commands: true });
    expect(withoutSkillLine).not.toMatch(/call read_skill/);
    const events: SSEEvent[] = [];
    await linked().run(ctxWith(createMemoryStore(), events), { commands: ['ibmcloud is vpc-create v1'], why: 'x' });
    expect(cardOf(events).card.read_first).toHaveLength(3);
  });
});
