import { inputsDigest } from '../deploy/inputs.js';
import { KEYS_URL, bearer, routeJwks } from './iam-token-helper.js';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { KINDS } from '../changes/kinds.js';
import { signProposal, type Proposal } from '../changes/proposal.js';
import { STALE_CARD } from '../deploy/actions.js';
import { SEC_ITEMS, type Design } from '../deploy/design.js';
import { renderSdd, sddModel } from '../deploy/sdd.js';
import { BUSY, inflight } from '../deploy/inflight.js';
import { DeployRefusal, DeployService } from '../deploy/service.js';
import type { Deployment } from '../deploy/types.js';
import { sectionsOf } from '../docs/model.js';
import { createMemoryStore } from '../store/memory.js';
import { deployTools } from '../tools/deploy.js';
import type { ToolContext } from '../tools/types.js';
import type { Entry } from '../corpus/types.js';

const secret = Buffer.alloc(32, 5);
const entry = {
  id: 'cat-1', title: 'T', type: 'deployable', deploys_with: 'projects', verification: 'documented',
  source: { kind: 'catalog', url: 'https://x.example/o' },
  flavors: [{ name: 'standard', label: 'Standard', version: '1.0.0', version_locator: 'l', inputs: [] }],
} as unknown as Entry;
const design = (over: Partial<Design> = {}): Design => ({
  intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: ['d'],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })), ...over,
});
/** What write_design now takes: the roles, decisions and sizing the three tabs show. */
const newDesign = (over: Partial<Design> = {}): Design => design({
  components: [{ name: 'App', role: 'Runs the app' }],
  adrs: [{ number: 'ADR-1', title: 't', parts: ['App'], chosen: 'a', why: 'w', alternatives: [{ option: 'b', reason: 'r' }], trade_off: 'x', risks: [], basis: "the assistant's judgement", status: 'proposed' }],
  sizing: [{ assumption: 'a', part: 'App', value: '1', basis: 'assumption, not measured', why: 'w', adr: 'ADR-1', price_line: 'Monthly estimate' }],
  security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n', adr: 'ADR-1' })), ...over,
});
const dep = (over: Partial<Deployment> = {}): Deployment => ({
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'cat-1', flavor: 'standard', locator: 'l', name: 'My app', region: 'eu-de',
  resource_group: 'rg', inputs: {}, input_set: { sources: {}, not_set: [], secrets: [] }, project_id: 'pr', config_id: 'cf', config_version: 2, state: 'validated',
  preview: { add: 12, update: 0, destroy: 0, resources: [], monthly_cost: '41.20', currency: 'USD', validated_at: 't', validated_version: 2 },
  sdd: [{ version: 1, config_version: 2, written: 't', design: design() }], ...over,
});
const net = async (input: string | URL | Request, _init: RequestInit = {}) => {
  const url = String(input);
  if (url === KEYS_URL) return routeJwks.fetch(url);
  throw new Error(`unexpected ${url}`);
};

let store: ReturnType<typeof createMemoryStore>;
let svc: DeployService;
let projects: { getConfig: ReturnType<typeof vi.fn>; approve: ReturnType<typeof vi.fn>; deploy: ReturnType<typeof vi.fn> };
const corpus = { ready: async () => undefined, get: (id: string) => (id === 'cat-1' ? entry : undefined) };
const SECTIONS = sectionsOf(sddModel(dep(), 1, entry));
const SEC = 'Settings';
const stored = async (id = 'd-1', who = 'IBMid-a') => (await store.getDeployment(who, id))!;

beforeEach(async () => {
  inflight.clear();
  store = createMemoryStore();
  await store.putDeployment(dep());
  await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b' }));
  projects = {
    getConfig: vi.fn(async () => ({ state: 'validated', version: 2 })),
    approve: vi.fn(async () => undefined), deploy: vi.fn(async () => undefined),
  };
  svc = new DeployService({ appAccount: 'acc',  projects: projects as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus, canCreate: async () => ({ ok: true, reason: '' }), busyWaitMs: 20 });
});

describe('addComment', () => {
  it('adds an open comment with id, version, section, text and time', async () => {
    const c = await svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: '  Why this size?  ' }, SECTIONS);
    expect(c).toMatchObject({ sdd_version: 1, section: SEC, text: 'Why this size?', status: 'open' });
    expect(c.id).toMatch(/^c-[0-9a-f]{8}$/);
    expect(Number.isNaN(Date.parse(c.time))).toBe(false);
    expect((await stored()).comments).toEqual([c]);
  });
  it('a record with no comments field works everywhere', async () => {
    expect((await svc.get('IBMid-a', 'd-1'))!.comments).toBeUndefined();
    expect((await svc.list('IBMid-a'))).toHaveLength(1);
    expect(await svc.saveDesign('IBMid-a', 'd-1', design())).toBe(2);
    const tool = deployTools(svc, { passwordInputs: async () => [] }).find((t) => t.name === 'get_deployment')!;
    const r = await tool.run(ctx(), tool.input.parse({ deployment_id: 'd-1' }));
    expect(r.data).toMatchObject({ id: 'd-1' });
  });
  it.each([
    ['unknown section', { sdd_version: 1, section: 'Nope', text: 'x' }, /section/i],
    ['version that does not exist', { sdd_version: 9, section: SEC, text: 'x' }, /version/i],
    ['empty text', { sdd_version: 1, section: SEC, text: '   ' }, /text/i],
    ['1001 characters', { sdd_version: 1, section: SEC, text: 'a'.repeat(1001) }, /1000/],
  ])('rejects %s and stores nothing', async (_n, input, msg) => {
    await expect(svc.addComment('IBMid-a', 'd-1', input, SECTIONS)).rejects.toThrow(msg);
    await expect(svc.addComment('IBMid-a', 'd-1', input, SECTIONS)).rejects.toBeInstanceOf(DeployRefusal);
    expect((await stored()).comments).toBeUndefined();
  });
  it('rejects the 101st comment', async () => {
    const comments = Array.from({ length: 100 }, (_, i) => ({ id: `c-${String(i).padStart(8, '0')}`, sdd_version: 1, section: SEC, text: 't', time: 't', status: 'open' as const }));
    await store.putDeployment(dep({ comments }));
    await expect(svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS)).rejects.toThrow(/100/);
    expect((await stored()).comments).toHaveLength(100);
  });
  it.each(['deploying', 'deployed', 'deploy_failed', 'removing', 'remove_failed', 'removed'] as const)('refuses a comment once the design is closed (%s)', async (state) => {
    await store.putDeployment(dep({ state }));
    const err = await svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS).catch((e) => e);
    expect(err).toBeInstanceOf(DeployRefusal);
    expect(err.code).toBe('state');
    expect(err.message).toBe('Comments can be added while the design can still change: before the deployment is approved.');
    expect((await stored()).comments).toBeUndefined();
  });
  it.each(['validating', 'validated', 'validation_failed'] as const)('accepts a comment while %s', async (state) => {
    await store.putDeployment(dep({ state }));
    await expect(svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS)).resolves.toMatchObject({ status: 'open' });
  });
  it('rejects another user\'s deployment', async () => {
    await expect(svc.addComment('IBMid-a', 'd-2', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS)).rejects.toThrow(/No deployment/);
    expect((await stored()).comments).toBeUndefined();
    expect((await stored('d-2', 'IBMid-b')).comments).toBeUndefined();
  });
  it('is refused while the deployment is busy', async () => {
    inflight.add('IBMid-a/d-1');
    await expect(svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS)).rejects.toMatchObject({ message: BUSY, code: 'busy' });
  });
  it('does not change config_version, sdd, approved or state', async () => {
    const before = await stored();
    await svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS);
    const after = await stored();
    expect(after).toEqual({ ...before, comments: after.comments });
  });
});

describe('saveDesign with comments', () => {
  const comment = async (text = 'Why?') => svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text }, SECTIONS);

  it('refuses while a comment is open and has no reply, naming the comment, and stores nothing', async () => {
    const c = await comment('Why this size? ' + 'z'.repeat(200));
    const err = await svc.saveDesign('IBMid-a', 'd-1', design()).catch((e) => e as Error);
    expect(err).toBeInstanceOf(DeployRefusal);
    expect(err.message).toContain('Answer these open comments in comment_replies before writing a new version: ');
    expect(err.message).toContain(`${c.id} (${SEC}): "Why this size? ${'z'.repeat(105)}"`);
    expect(err.message).not.toContain('z'.repeat(106));
    expect((await stored()).sdd).toHaveLength(1);
  });
  it('with a reply for every open comment stores the version and marks them answered', async () => {
    const a = await comment('one');
    const b = await comment('two');
    const v = await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: a.id, reply: 'Because A' }, { comment_id: b.id, reply: 'Because B' }] }));
    expect(v).toBe(2);
    const d = await stored();
    expect(d.comments!.map((c) => c.answered)).toEqual([
      { version: 2, reply: 'Because A', time: expect.any(String) },
      { version: 2, reply: 'Because B', time: expect.any(String) },
    ]);
    expect(d.comments!.every((c) => c.status === 'answered')).toBe(true);
    expect(JSON.stringify(d.sdd![1].design)).not.toContain('comment_replies');
  });
  it('refuses a reply for an unknown comment id or an answered one, and stores nothing', async () => {
    const a = await comment();
    await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: a.id, reply: 'ok' }] }));
    for (const id of ['c-ffffffff', a.id]) {
      await expect(svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: id, reply: 'x' }] }))).rejects.toBeInstanceOf(DeployRefusal);
    }
    expect((await stored()).sdd).toHaveLength(2);
    // another deployment's comment id
    await store.putDeployment(dep({ id: 'd-3', comments: [{ id: 'c-12345678', sdd_version: 1, section: SEC, text: 't', time: 't', status: 'open' }] }));
    await expect(svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: 'c-12345678', reply: 'x' }] }))).rejects.toThrow(/not a comment/);
  });
  it('two parallel saveDesign calls cannot both answer one comment', async () => {
    const a = await comment();
    const run = () => svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: a.id, reply: 'r' }] }));
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await stored()).sdd).toHaveLength(2);
  });
});

describe('the document', () => {
  it('shows "Answers to your comments" before "Decisions I made for you" only in the answering version, and a comment can be made on it', async () => {
    const hostile = '<script>alert(1)</script> & "q"';
    const c = await svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: hostile }, SECTIONS);
    await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: c.id, reply: '<img src=x onerror=y>' }] }));
    const d = await stored();
    const html = renderSdd(d, 2, entry);
    const at = html.indexOf('<h2>Answers to your comments</h2>');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(html.indexOf('<h2>Decisions I made for you</h2>'));
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(renderSdd(d, 1, entry)).not.toContain('Answers to your comments');
    expect(sectionsOf(sddModel(d, 2, entry))).toContain('Answers to your comments');
    await expect(svc.addComment('IBMid-a', 'd-1', { sdd_version: 2, section: 'Answers to your comments', text: 'follow up' }, sectionsOf(sddModel(d, 2, entry)))).resolves.toMatchObject({ sdd_version: 2 });
  });
});

function ctx(): ToolContext {
  return { client: {}, apiKey: 'k', signal: new AbortController().signal, emit: (e: unknown) => emitted.push(e),
    changes: { identity: async () => ({ iamId: 'IBMid-a', accountId: 'acc' }), store, secret, model: 'bob' } } as unknown as ToolContext;
}
const emitted: unknown[] = [];

describe('tools', () => {
  const tool = (name: string) => deployTools(svc, { passwordInputs: async () => [] }).find((t) => t.name === name)!;
  const open = () => svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'Why?' }, SECTIONS);

  it('get_deployment returns only open comments plus a count of answered ones, and its description says so', async () => {
    const c = await open();
    const answered = { id: 'c-aaaaaaaa', sdd_version: 1, section: SEC, text: 'old', time: 't', status: 'answered' as const, answered: { version: 2, reply: 'r', time: 't' } };
    await store.putDeployment({ ...(await stored()), comments: [answered, c] });
    const t = tool('get_deployment');
    const r = await t.run(ctx(), t.input.parse({ deployment_id: 'd-1' }));
    expect((r.data as { comments: unknown[] }).comments).toEqual([c]);
    expect((r.data as { answered_comments: number }).answered_comments).toBe(1);
    expect(t.description).toContain("comments: only the open ones, which must be answered in write_design's comment_replies; answered_comments is how many were already answered");
  });
  it('write_design takes comment_replies, documents them, and refuses an unanswered comment with the reason', async () => {
    const c = await open();
    const t = tool('write_design');
    expect(t.description).toContain('comment_replies');
    const refused = await t.run(ctx(), t.input.parse({ deployment_id: 'd-1', design: newDesign() }));
    expect(refused.data).toMatchObject({ refused: true });
    expect((refused.data as { reason: string }).reason).toContain(c.id);
    const ok = await t.run(ctx(), t.input.parse({ deployment_id: 'd-1', design: newDesign({ comment_replies: [{ comment_id: c.id, reply: 'because' }] }) }));
    expect(ok.data).toEqual({ sdd_version: 2 });
    expect(t.input.safeParse({ deployment_id: 'd-1', design: newDesign({ comment_replies: [{ comment_id: c.id, reply: '' }] }) }).success).toBe(false);
    expect(t.input.safeParse({ deployment_id: 'd-1', design: newDesign({ comment_replies: [{ comment_id: c.id, reply: 'x'.repeat(301) }] }) }).success).toBe(false);
  });
  it('the deploy summary says "2 open comments on the design"; with none it is unchanged; params are unchanged', async () => {
    const t = tool('propose_deployment');
    const propose = async () => { emitted.length = 0; await t.run(ctx(), t.input.parse({ deployment_id: 'd-1', action: 'deploy' })); return (emitted[0] as { data: { proposal: Proposal } }).data.proposal; };
    const none = await propose();
    const plain = 'Deploy My app to eu-de: 41.20 USD a month at list price (your account may have a discount), 12 resources to add';
    expect(none.summary).toBe(`${plain}. Resource group: rg.`);
    await open();
    expect((await propose()).summary).toBe(`${plain}, 1 open comment on the design. Resource group: rg.`);
    await open();
    const two = await propose();
    expect(two.summary).toBe(`${plain}, 2 open comments on the design. Resource group: rg.`);
    expect(two.params).toEqual(none.params);
  });
  it('a comment made after a card was shown does not make the card stale', async () => {
    const card: Proposal = { id: 'p-1', model: 'bob', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
      account_id: 'acc', iam_id: 'IBMid-a', params: { deployment_id: 'd-1', resource_group: 'rg', sdd_version: 1, config_version: 2, inputs_digest: inputsDigest({}) }, risk: KINDS.deploy_package.risk, summary: 's', exp: Date.now() + 60_000 };
    await open();
    const a = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc });
    const res = await request(a).post('/api/approve').set('Authorization', bearer('key-a')).send({ token: signProposal(card, secret), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: true, started: true });
    expect(res.body.reason).not.toBe(STALE_CARD);
  });
  it('approval closes open comments with the reason; an answered comment is unchanged', async () => {
    const card: Proposal = { id: 'p-2', model: 'bob', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'My app', region: 'eu-de',
      account_id: 'acc', iam_id: 'IBMid-a', params: { deployment_id: 'd-1', resource_group: 'rg', sdd_version: 1, config_version: 2, inputs_digest: inputsDigest({}) }, risk: KINDS.deploy_package.risk, summary: 's', exp: Date.now() + 60_000 };
    const answered = { id: 'c-aaaaaaaa', sdd_version: 1, section: SEC, text: 'old', time: 't', status: 'answered' as const, answered: { version: 1, reply: 'r', time: 't' } };
    const o = await open();
    await store.putDeployment({ ...(await stored()), comments: [answered, ...((await stored()).comments ?? [])] });
    const a = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc });
    const res = await request(a).post('/api/approve').set('Authorization', bearer('key-a')).send({ token: signProposal(card, secret), decision: 'approve' });
    expect(res.body).toMatchObject({ ok: true, started: true });
    const after = await stored();
    expect(after.state).toBe('deploying');
    expect(after.comments!.find((c) => c.id === o.id)).toMatchObject({ status: 'closed', closed: { reason: 'Closed: approved before an answer' } });
    expect(Number.isNaN(Date.parse(after.comments!.find((c) => c.id === o.id)!.closed!.time))).toBe(false);
    expect(after.comments!.find((c) => c.id === 'c-aaaaaaaa')).toEqual(answered);
  });
});

describe('routes', () => {
  const app = () => createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc, corpus: corpus as never });
  const get = (path: string, key = 'key-a') => request(app()).get(path).set('Authorization', bearer(key));
  const post = (path: string, body: unknown, key = 'key-a') => request(app()).post(path).set('Authorization', bearer(key)).send(body as object);

  it('GET shows sections and comments of every version', async () => {
    const c = await svc.addComment('IBMid-a', 'd-1', { sdd_version: 1, section: SEC, text: 'x' }, SECTIONS);
    const r = await get('/api/deployments/d-1/sdd/1/comments');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ sections: SECTIONS, comments: [c], state: 'validated' });
  });
  it('planned diagram download uses the requested version', async () => {
    const v1 = dep().sdd![0];
    await store.putDeployment(dep({
      preview: { add: 1, update: 0, destroy: 0, resources: ['ibm_is_vpc.newvpc'], validated_at: 't', validated_version: 2 },
      sdd: [{ ...v1, plan: { preview: { add: 1, update: 0, destroy: 0, resources: ['ibm_is_vpc.oldvpc'], validated_at: 't', validated_version: 2 } } }, { ...v1, version: 2 }],
    }));
    const svg = async (v: number) => (await get(`/api/deployments/d-1/sdd/${v}/diagram`).buffer(true).parse((r, cb) => { const b: Buffer[] = []; r.on('data', (x: Buffer) => b.push(x)); r.on('end', () => cb(null, Buffer.concat(b))); })).body.toString();
    const one = { status: 200, text: await svg(1) };
    const two = { text: await svg(2) };
    expect(one.status).toBe(200);
    expect(one.text).toContain('oldvpc');
    expect(one.text).not.toContain('newvpc');
    expect(two.text).toContain('newvpc');
  });
  it('POST creates a comment and answers 201', async () => {
    const r = await post('/api/deployments/d-1/sdd/1/comments', { section: SEC, text: 'Hello' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ section: SEC, text: 'Hello', status: 'open', sdd_version: 1 });
    expect((await stored()).comments).toHaveLength(1);
  });
  it('another user gets 404 on both, and nothing is stored', async () => {
    expect((await get('/api/deployments/d-2/sdd/1/comments')).status).toBe(404);
    expect((await post('/api/deployments/d-2/sdd/1/comments', { section: SEC, text: 'x' })).status).toBe(404);
    expect((await stored('d-2', 'IBMid-b')).comments).toBeUndefined();
  });
  it('404 for a version that does not exist; 400 for a bad section, empty or long text, or a bad body', async () => {
    expect((await get('/api/deployments/d-1/sdd/9/comments')).status).toBe(404);
    expect((await post('/api/deployments/d-1/sdd/9/comments', { section: SEC, text: 'x' })).status).toBe(404);
    for (const body of [{ section: 'Nope', text: 'x' }, { section: SEC, text: '' }, { section: SEC, text: 'a'.repeat(5000) }, { section: 5, text: 'x' }, {}]) {
      const r = await post('/api/deployments/d-1/sdd/1/comments', body);
      expect(r.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(typeof r.body.error).toBe('string');
    }
    expect((await stored()).comments).toBeUndefined();
  });
  it('409 when the deployment is busy', async () => {
    inflight.add('IBMid-a/d-1');
    const r = await post('/api/deployments/d-1/sdd/1/comments', { section: SEC, text: 'x' });
    expect(r.status).toBe(409);
    inflight.clear();
  });
  it('bodies never hold the model or an IBM key', async () => {
    const r = await post('/api/deployments/d-1/sdd/1/comments', { section: SEC, text: 'x' });
    const all = JSON.stringify([r.body, (await get('/api/deployments/d-1/sdd/1/comments')).body]);
    expect(all).not.toMatch(/key-a|bob|model/);
  });
});

describe('fix round 1', () => {
  const add = (text = 'Why?', v = 1) => svc.addComment('IBMid-a', 'd-1', { sdd_version: v, section: SEC, text }, SECTIONS);

  it('a comment added during a slow refresh survives the validating to validated write', async () => {
    await store.putDeployment(dep({ state: 'validating' }));
    let release!: () => void;
    projects.getConfig.mockImplementation(() => new Promise((r) => { release = () => r({ state: 'validated', version: 2 }); }));
    const refreshing = svc.refresh('IBMid-a', 'd-1');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const c = await add();
    release();
    const out = await refreshing;
    expect(out.state).toBe('validated');
    expect((await stored()).state).toBe('validated');
    expect((await stored()).comments).toEqual([c]);
  });
  it('a comment added during a removal poll survives', async () => {
    await store.putDeployment(dep({ state: 'removing', removing_since: '2026-11-01T10:00:00.000Z', undeployed_at: '2026-11-01T10:00:00.000Z' }));
    let release!: () => void;
    const slow = new Promise<unknown[]>((r) => { release = () => r([{ type: 'x', crn: 'crn:1', id: '1' }]); });
    (projects as Record<string, unknown>).resources = vi.fn(() => slow);
    const refreshing = svc.refresh('IBMid-a', 'd-1');
    await vi.waitFor(() => expect((projects as { resources: ReturnType<typeof vi.fn> }).resources).toHaveBeenCalled());
    const c = { id: 'c-00000001', sdd_version: 1, section: SEC, text: 't', time: 't', status: 'open' as const };
    await store.putDeployment({ ...(await stored()), comments: [c] });
    release();
    await refreshing;
    expect((await stored()).comments).toEqual([c]);
  });
  it('refusals carry a code', () => {
    expect(new DeployRefusal('x').code).toBe('invalid');
    expect(new DeployRefusal('x', undefined, 'busy').code).toBe('busy');
  });
  it('the route status comes from the code, not the message', async () => {
    const a = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc, corpus: corpus as never });
    const spy = vi.spyOn(svc, 'addComment');
    const send = () => request(a).post('/api/deployments/d-1/sdd/1/comments').set('Authorization', bearer('key-a')).send({ section: SEC, text: 'x' });
    for (const [code, status] of [['busy', 409], ['state', 409], ['not_found', 404], ['invalid', 400]] as const) {
      spy.mockRejectedValueOnce(new DeployRefusal('some other words', undefined, code));
      expect((await send()).status, code).toBe(status);
    }
  });
  it('refuses duplicate comment ids and whitespace-only replies, storing nothing', async () => {
    const c = await add();
    for (const replies of [[{ comment_id: c.id, reply: 'a' }, { comment_id: c.id, reply: 'b' }], [{ comment_id: c.id, reply: '   ' }]]) {
      await expect(svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: replies }))).rejects.toBeInstanceOf(DeployRefusal);
    }
    expect((await stored()).sdd).toHaveLength(1);
    expect((await stored()).comments![0].status).toBe('open');
  });
  it('the cap is 100 open comments; answered ones do not count; 1000 in total', async () => {
    const mk = (n: number, status: 'open' | 'answered') => Array.from({ length: n }, (_, i) => ({ id: `c-${status[0]}${String(i).padStart(7, '0')}`, sdd_version: 1, section: SEC, text: 't', time: 't', status, ...(status === 'answered' ? { answered: { version: 1, reply: 'r', time: 't' } } : {}) }));
    await store.putDeployment(dep({ comments: [...mk(150, 'answered'), ...mk(99, 'open')] }));
    await expect(add('fits')).resolves.toMatchObject({ status: 'open' });
    await expect(add('too many open')).rejects.toThrow(/100 open/);
    await store.putDeployment(dep({ comments: mk(1000, 'answered') }));
    await expect(add('too many in all')).rejects.toThrow(/1000/);
  });
  it('mixed replies (one answered, one missing) are refused and nothing is stored', async () => {
    const a = await add('one');
    const b = await add('two');
    const err = await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: a.id, reply: 'r' }] })).catch((e) => e as Error);
    expect(err.message).toContain(b.id);
    expect(err.message).not.toContain(a.id);
    const d = await stored();
    expect(d.sdd).toHaveLength(1);
    expect(d.comments!.map((c) => c.status)).toEqual(['open', 'open']);
  });
  it('another user\'s comment id in comment_replies is refused', async () => {
    await store.putDeployment(dep({ id: 'd-2', iam_id: 'IBMid-b', comments: [{ id: 'c-0badcafe', sdd_version: 1, section: SEC, text: 't', time: 't', status: 'open' }] }));
    await expect(svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: 'c-0badcafe', reply: 'x' }] }))).rejects.toThrow(/not a comment/);
    expect((await stored('d-2', 'IBMid-b')).comments![0].status).toBe('open');
  });
  it('GET lists comments across two versions, with the sections of the version asked for', async () => {
    const c1 = await add('first');
    await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: c1.id, reply: 'done' }] }));
    const d = await stored();
    const s2 = sectionsOf(sddModel(d, 2, entry));
    const c2 = await svc.addComment('IBMid-a', 'd-1', { sdd_version: 2, section: 'Answers to your comments', text: 'second' }, s2);
    const a = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc, corpus: corpus as never });
    const get = (v: number) => request(a).get(`/api/deployments/d-1/sdd/${v}/comments`).set('Authorization', bearer('key-a'));
    const r2 = await get(2);
    expect(r2.body.sections).toEqual(s2);
    expect(r2.body.comments.map((c: { id: string }) => c.id)).toEqual([c1.id, c2.id]);
    expect((await get(1)).body.sections).toEqual(SECTIONS);
    expect((await get(1)).body.comments).toHaveLength(2);
  });
  it('responses do not hold the key or the model for a realistic comment', async () => {
    const a = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret, deploy: svc, corpus: corpus as never });
    const r = await request(a).post('/api/deployments/d-1/sdd/1/comments').set('Authorization', bearer('key-a')).send({ section: SEC, text: 'Why is the VPC in eu-de and not a second zone? Please explain the cost.' });
    expect(r.status).toBe(201);
    const g = await request(a).get('/api/deployments/d-1/sdd/1/comments').set('Authorization', bearer('key-a'));
    expect(JSON.stringify([r.body, g.body])).not.toMatch(/key-a|IBMid|bob|"model"/);
  });
  it('a refresh that read before a design was saved keeps the new version and its answered marks', async () => {
    const c = await add();
    await store.putDeployment({ ...(await stored()), state: 'validating' });
    let release!: () => void;
    projects.getConfig.mockImplementation(() => new Promise((r) => { release = () => r({ state: 'validated', version: 2 }); }));
    const refreshing = svc.refresh('IBMid-a', 'd-1');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const before = await stored();
    await store.putDeployment({ ...before, state: 'validated' });
    await svc.saveDesign('IBMid-a', 'd-1', design({ comment_replies: [{ comment_id: c.id, reply: 'done' }] }));
    release();
    await refreshing;
    const d = await stored();
    expect(d.sdd).toHaveLength(2);
    expect(d.comments![0]).toMatchObject({ status: 'answered', answered: { version: 2, reply: 'done' } });
  });
});
