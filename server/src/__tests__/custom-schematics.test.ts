import { describe, it, expect, vi } from 'vitest';
import { createSchematicsClient, SchematicsError } from '../deploy/custom/schematics.js';
import { TF_VERSION } from '../deploy/custom/tfcheck.js';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const auth = { token: async () => 'SECRET-TOKEN', refreshToken: async () => 'REFRESH-TOKEN' };
const BASE = 'https://eu-de.schematics.cloud.ibm.com';

function setup(...responses: (() => Response)[]) {
  let i = 0;
  const f = vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => responses[Math.min(i++, responses.length - 1)]());
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  return { f, sleeps, sc: createSchematicsClient(auth, { fetch: f as unknown as typeof fetch, sleep }) };
}
const STORED = [
  { name: 'name', value: 'gw', type: 'string', secure: false, description: '' },
  { name: 'vpc_crns', value: '["a"]', type: 'list(string)', secure: false, description: '' },
  { name: 'iam_token', value: 'OLD-TOKEN', type: 'string', secure: true, description: '' },
];
const WS_BODY = () => json({ id: 'ws-1', template_data: [{ id: 'tpl-1', variablestore: STORED }] });
const OK = () => json({});
/** The three answers a job start needs: the workspace, the token set, the job. */
const jobStart = (jobId = 'job-9') => [WS_BODY, OK, () => json({ activityid: jobId }, 202)];
const call = (f: ReturnType<typeof setup>['f'], n = 0) => ({ url: String(f.mock.calls[n][0]), init: f.mock.calls[n][1] as RequestInit });
const hdr = (init: RequestInit): Record<string, string> => init.headers as Record<string, string>;

/** Reads a ustar archive: name to content. */
function untar(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let off = 0;
  while (off + 512 <= buf.length && buf[off] !== 0) {
    const name = buf.subarray(off, off + 100).toString('utf-8').replace(/\0.*$/s, '');
    const size = parseInt(buf.subarray(off + 124, off + 136).toString('utf-8').replace(/\0.*$/s, '').trim(), 8);
    const sum = parseInt(buf.subarray(off + 148, off + 154).toString('utf-8'), 8);
    const header = Buffer.from(buf.subarray(off, off + 512));
    header.fill(0x20, 148, 156);
    expect(sum).toBe(header.reduce((a, b) => a + b, 0));
    expect(buf.subarray(off + 257, off + 262).toString()).toBe('ustar');
    out[name] = buf.subarray(off + 512, off + 512 + size).toString('utf-8');
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

describe('Schematics client', () => {
  it('createWorkspace posts the workspace and returns the ids', async () => {
    const { f, sc } = setup(() => json({ id: 'eu-de.workspace.x.1', template_data: [{ id: 'tpl-1' }] }, 201));
    expect(await sc.createWorkspace('aa-tgw', 'rg-1', 'eu-de')).toEqual({ id: 'eu-de.workspace.x.1', template_id: 'tpl-1' });
    const { url, init } = call(f);
    expect(url).toBe(`${BASE}/v1/workspaces`);
    expect(init.method).toBe('POST');
    expect(hdr(init).Authorization).toBe('Bearer SECRET-TOKEN');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'aa-tgw',
      type: [TF_VERSION],
      location: 'eu-de',
      resource_group: 'rg-1',
      template_data: [{ folder: '.', type: TF_VERSION }],
    });
  });

  it('upload sends a plain (not gzipped) tar built from the parsed files, field "file"', async () => {
    const { f, sc } = setup(() => json({}));
    const files = { 'main.tf.json': { resource: { a: { b: {} } }, dup: 1 }, 'vars.tf.json': { variable: { x: {} } } };
    await sc.upload('ws-1', 'tpl-1', files);
    const { url, init } = call(f);
    expect(url).toBe(`${BASE}/v1/workspaces/ws-1/template_data/tpl-1/template_repo_upload`);
    expect(init.method).toBe('PUT');
    expect(hdr(init).Authorization).toBe('Bearer SECRET-TOKEN');
    const file = (init.body as FormData).get('file') as Blob;
    expect(file.type).toBe('application/x-tar');
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes[0]).not.toBe(0x1f);
    const tar = untar(bytes);
    expect(Object.keys(tar).sort()).toEqual(['main.tf.json', 'vars.tf.json']);
    expect(tar['main.tf.json']).toBe(JSON.stringify(files['main.tf.json'], null, 2));
    expect(tar['vars.tf.json']).toBe(JSON.stringify(files['vars.tf.json'], null, 2));
  });

  it('upload refuses a file name that cannot be stored safely', async () => {
    const { f, sc } = setup(() => json({}));
    await expect(sc.upload('w', 't', { '../x.tf.json': {} })).rejects.toThrow(/file name/);
    await expect(sc.upload('w', 't', { ['a'.repeat(101) + '.tf.json']: {} })).rejects.toThrow(/file name/);
    expect(f).not.toHaveBeenCalled();
  });

  it('setVariables puts a variablestore', async () => {
    const { f, sc } = setup(() => json({}));
    await sc.setVariables('ws-1', 'tpl-1', { deployment_tag: 'aa-deployment:d1', global: 'true' }, {});
    const { url, init } = call(f);
    expect(url).toBe(`${BASE}/v1/workspaces/ws-1/template_data/tpl-1/values`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({
      variablestore: [
        { name: 'deployment_tag', value: 'aa-deployment:d1' },
        { name: 'global', value: 'true' },
      ],
    });
  });

  it('setVariables sends the declared type of each variable from the files it is given, with no prior upload', async () => {
    const { f, sc } = setup(() => json({}));
    await sc.setVariables('ws-1', 'tpl-1', { l: '["a"]', b: 'true', s: 'x', n: '1', other: 'y' }, { 'v.tf.json': { variable: { l: { type: 'list(string)' }, b: { type: 'bool' }, s: { type: 'string' }, n: {} } } });
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(call(f).init.body)).variablestore).toEqual([
      { name: 'l', value: '["a"]', type: 'list(string)' },
      { name: 'b', value: 'true', type: 'bool' },
      { name: 's', value: 'x', type: 'string' },
      { name: 'n', value: '1' },
      { name: 'other', value: 'y' },
    ]);
  });

  it.each([
    ['plan', 'POST', 'plan'],
    ['apply', 'PUT', 'apply'],
    ['destroy', 'PUT', 'destroy'],
  ] as const)('%s starts a job with the refresh token and returns its id', async (name, method, seg) => {
    const { f, sc } = setup(...jobStart());
    expect(await sc[name]('ws-1')).toEqual({ job_id: 'job-9' });
    const { url, init } = call(f, 2);
    expect(url).toBe(`${BASE}/v1/workspaces/ws-1/${seg}`);
    expect(init.method).toBe(method);
    expect(hdr(init).Authorization).toBe('Bearer SECRET-TOKEN');
    expect(hdr(init).refresh_token).toBe('REFRESH-TOKEN');
  });

  describe('job credential', () => {
    it.each(['plan', 'apply', 'destroy'] as const)('%s first sets a fresh secure iam_token variable with the others kept, then starts the job', async (name) => {
      let n = 0;
      const f = vi.fn(async (..._a: unknown[]) => [WS_BODY, OK, () => json({ activityid: 'j' })][Math.min(f.mock.calls.length - 1, 2)]());
      const sc = createSchematicsClient({ token: async () => `TOKEN-${++n}`, refreshToken: async () => 'not_supported' }, { fetch: f as unknown as typeof fetch });
      await sc[name]('ws-1');
      expect(f).toHaveBeenCalledTimes(3);
      const get = f.mock.calls[0] as unknown as [string, RequestInit];
      expect(String(get[0])).toBe(`${BASE}/v1/workspaces/ws-1`);
      expect(get[1].method ?? 'GET').toBe('GET');
      const put = f.mock.calls[1] as unknown as [string, RequestInit];
      expect(String(put[0])).toBe(`${BASE}/v1/workspaces/ws-1/template_data/tpl-1/values`);
      expect(put[1].method).toBe('PUT');
      const body = JSON.parse(String(put[1].body));
      expect(Object.keys(body)).toEqual(['variablestore']);
      expect(body.variablestore).toEqual([
        { name: 'name', value: 'gw', type: 'string' },
        { name: 'vpc_crns', value: '["a"]', type: 'list(string)' },
        { name: 'iam_token', value: 'TOKEN-1', type: 'string', secure: true },
      ]);
      const job = f.mock.calls[2] as unknown as [string, RequestInit];
      expect(String(job[0])).toContain(`/v1/workspaces/ws-1/${name}`);
    });

    it('sets the token when the workspace holds no token yet, and refuses to drop another secure value', async () => {
      const plain = () => json({ template_data: [{ id: 'tpl-1', variablestore: [{ name: 'a', value: 'b' }] }] });
      const one = setup(plain, OK, () => json({ activityid: 'j' }));
      await one.sc.plan('ws-1');
      expect(JSON.parse(String(call(one.f, 1).init.body)).variablestore).toEqual([{ name: 'a', value: 'b' }, { name: 'iam_token', value: 'SECRET-TOKEN', type: 'string', secure: true }]);
      const other = setup(() => json({ template_data: [{ id: 'tpl-1', variablestore: [{ name: 'k', value: '', secure: true }] }] }));
      await expect(other.sc.plan('ws-1')).rejects.toThrow(/not started/i);
      expect(other.f).toHaveBeenCalledTimes(1);
    });

    it('a second job gets a new token', async () => {
      let n = 0;
      const f = vi.fn(async (..._a: unknown[]) => [WS_BODY, OK, () => json({ activityid: 'j' })][(f.mock.calls.length - 1) % 3]());
      const sc = createSchematicsClient({ token: async () => `TOKEN-${++n}`, refreshToken: async () => 'not_supported' }, { fetch: f as unknown as typeof fetch });
      await sc.plan('ws-1');
      await sc.plan('ws-1');
      const sent = [1, 4].map((i) => JSON.parse(String((f.mock.calls[i] as unknown as [string, RequestInit])[1].body)).variablestore.find((v: { name: string }) => v.name === 'iam_token').value);
      expect(sent[0]).not.toBe(sent[1]);
    });

    it('a failure to set the token stops the job: no job request is sent, and the error is plain and holds no token', async () => {
      const { f, sc } = setup(WS_BODY, () => json({ description: 'rejected value SECRET-TOKEN', errors: [] }, 400));
      const err = await sc.apply('ws-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchematicsError);
      expect((err as SchematicsError).message).toMatch(/not started/i);
      expect((err as SchematicsError).message).not.toContain('SECRET-TOKEN');
      expect(f).toHaveBeenCalledTimes(2);
    });

    it('a workspace without a template id stops the job before anything is set', async () => {
      const { f, sc } = setup(() => json({ id: 'ws-1', template_data: [] }));
      await expect(sc.plan('ws-1')).rejects.toThrow(/not started/i);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('a token that cannot be obtained stops the job with a plain error', async () => {
      const f = vi.fn(async () => json({}));
      const sc = createSchematicsClient({ token: async () => { throw new Error('exchange failed with KEY-123'); }, refreshToken: async () => 'x' }, { fetch: f as unknown as typeof fetch });
      const err = await sc.destroy('ws-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchematicsError);
      expect((err as SchematicsError).message).not.toContain('KEY-123');
      expect(f).not.toHaveBeenCalled();
    });

    it('no thrown message from any call holds the token, even when IBM echoes it', async () => {
      const { sc } = setup(() => json({ description: 'bad header Bearer SECRET-TOKEN' }, 400));
      const err = await sc.setVariables('ws-1', 'tpl-1', {}, {}).catch((e: unknown) => e);
      expect((err as Error).message).not.toContain('SECRET-TOKEN');
    });

    it('a lock on setting the token is waited out; the job request is still sent once', async () => {
      const lock = () => json({ description: 'The workspace was temporarily locked by x. Please wait.' }, 409);
      const { f, sc, sleeps } = setup(WS_BODY, lock, OK, () => json({ activityid: 'job-9' }));
      expect(await sc.apply('ws-1')).toEqual({ job_id: 'job-9' });
      expect(sleeps).toEqual([2000]);
      expect(f).toHaveBeenCalledTimes(4);
      expect(String(call(f, 3).url)).toContain('/apply');
    });
  });

  it('a 409 locked workspace on apply is a SchematicsError with status 409 and no secrets', async () => {
    const { sc } = setup(WS_BODY, OK, () => json({ description: 'workspace is locked', messages: [] }, 409));
    const err = await sc.apply('ws-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchematicsError);
    expect((err as SchematicsError).status).toBe(409);
    expect((err as SchematicsError).message).toContain('workspace is locked');
    expect((err as SchematicsError).message).not.toContain('SECRET-TOKEN');
    expect((err as SchematicsError).message).not.toContain('REFRESH-TOKEN');
  });

  it('an unreachable service is a SchematicsError with status 0', async () => {
    const f = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED with SECRET-TOKEN');
    });
    const sc = createSchematicsClient(auth, { fetch: f as unknown as typeof fetch });
    const err = await sc.plan('ws-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchematicsError);
    expect((err as SchematicsError).status).toBe(0);
    expect((err as SchematicsError).message).not.toContain('SECRET-TOKEN');
  });

  it.each([
    ['job_pending', 'running'],
    ['job_in_progress', 'running'],
    ['job_finished', 'done'],
    ['job_failed', 'failed'],
    ['job_cancelled', 'failed'],
  ] as const)('job maps %s to %s', async (code, status) => {
    const { f, sc } = setup(() => json({ status: { workspace_job_status: { status_code: code } }, updated_at: '2026-11-04T10:00:00Z' }));
    const j = await sc.job('job-1');
    expect(j.status).toBe(status);
    expect(call(f).url).toBe(`${BASE}/v2/jobs/job-1`);
    if (status !== 'running') expect(j.finished).toBe('2026-11-04T10:00:00Z');
    else expect(j.finished).toBeUndefined();
  });

  it('log returns the details text', async () => {
    const { f, sc } = setup(() => json({ details: 'Error: boom\n' }));
    expect(await sc.log('job-1')).toBe('Error: boom\n');
    expect(call(f).url).toBe(`${BASE}/v2/jobs/job-1/logs`);
  });

  it('resources lists managed resources with ids and crns, skipping data sources', async () => {
    const { f, sc } = setup(() =>
      json([
        {
          template_id: 'tpl-1',
          resources: [
            { mode: 'managed', type: 'ibm_tg_gateway', name: 'gw', instances: [{ attributes: { id: 'gw-1', crn: 'crn:v1:bluemix:public:transit:global:a/x::gateway:gw-1' } }] },
            { mode: 'managed', type: 'ibm_tg_connection', name: 'c', instances: [{ attributes: { id: 'gw-1/c-1' } }, { attributes: { id: 'gw-1/c-2' } }] },
            { mode: 'data', type: 'ibm_is_vpc', name: 'v', instances: [{ attributes: { id: 'vpc-1' } }] },
          ],
        },
      ]),
    );
    const r = await sc.resources('ws-1');
    expect(call(f).url).toBe(`${BASE}/v1/workspaces/ws-1/resources`);
    expect(r).toEqual([
      { type: 'ibm_tg_gateway', id: 'gw-1', crn: 'crn:v1:bluemix:public:transit:global:a/x::gateway:gw-1', name: 'gw' },
      { type: 'ibm_tg_connection', id: 'gw-1/c-1', name: 'c' },
      { type: 'ibm_tg_connection', id: 'gw-1/c-2', name: 'c' },
    ]);
  });

  it('busy returns the running job id, or undefined when nothing runs', async () => {
    const running = setup(() => json({ actions: [{ action_id: 'old', status: 'COMPLETED' }, { action_id: 'job-7', status: 'INPROGRESS' }] }));
    expect(await running.sc.busy('ws-1')).toBe('job-7');
    expect(call(running.f).url).toBe(`${BASE}/v1/workspaces/ws-1/actions`);
    const idle = setup(() => json({ actions: [{ action_id: 'old', status: 'COMPLETED' }] }));
    expect(await idle.sc.busy('ws-1')).toBeUndefined();
  });

  it('jobs lists the workspace actions with id, lower-case kind and time', async () => {
    const { sc } = setup(() => json({ actions: [{ action_id: 'a1', name: 'PLAN', performed_at: '2026-11-04T10:00:00Z' }, { action_id: 'a2', name: 'APPLY', performed_at: '2026-11-04T10:05:00Z' }, { name: 'APPLY' }] }));
    expect(await sc.jobs('ws-1')).toEqual([{ id: 'a1', kind: 'plan', at: '2026-11-04T10:00:00Z' }, { id: 'a2', kind: 'apply', at: '2026-11-04T10:05:00Z' }]);
  });

  it('deleteWorkspace deletes without destroying resources, and a 404 counts as done', async () => {
    const { f, sc } = setup(() => new Response('', { status: 404 }));
    await sc.deleteWorkspace('ws-1');
    const { url, init } = call(f);
    expect(url).toBe(`${BASE}/v1/workspaces/ws-1?destroy_resources=false`);
    expect(init.method).toBe('DELETE');
    expect(hdr(init).refresh_token).toBe('REFRESH-TOKEN');
  });

  it('sends no refresh_token header when IAM gave the text "not_supported" (an API key exchange)', async () => {
    const f = vi.fn(async (..._a: unknown[]) => [WS_BODY, OK, () => json({ activityid: 'j1' })][f.mock.calls.length - 1]());
    const sc = createSchematicsClient({ token: async () => 'T', refreshToken: async () => 'not_supported' }, { fetch: f as unknown as typeof fetch });
    await sc.plan('ws');
    expect(hdr(f.mock.calls[2][1] as unknown as RequestInit).refresh_token).toBeUndefined();
  });

  describe('workspace lock', () => {
    const LOCK = 'The workspace was temporarily locked by someone@example.com at 2026-11-04T10:00:00Z. Please wait until any current actions against your Workspace have completed.';
    const lock = () => json({ description: LOCK }, 409);

    it('waits and retries a lock 409, then succeeds', async () => {
      const { f, sc, sleeps } = setup(lock, lock, () => json({}, 200));
      await sc.setVariables('ws', 'tpl', { a: 'b' }, {});
      expect(f).toHaveBeenCalledTimes(3);
      expect(sleeps).toEqual([2000, 4000]);
    });

    it('gives up after the cap with the usual error', async () => {
      const { f, sc, sleeps } = setup(lock);
      await expect(sc.setVariables('ws', 'tpl', {}, {})).rejects.toMatchObject({ name: 'SchematicsError', status: 409 });
      expect(sleeps.every((ms) => ms >= 2000 && ms <= 10_000)).toBe(true);
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(90_000);
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(80_000);
      expect(f.mock.calls.length).toBe(sleeps.length + 1);
    });

    it('does not retry a different 409', async () => {
      const { f, sc, sleeps } = setup(() => json({ description: 'Workspace name already exists' }, 409));
      await expect(sc.createWorkspace('n', 'g', 'eu-de')).rejects.toMatchObject({ status: 409 });
      expect(f).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    });

    it('apply after a lock 409 gets exactly one accepted request', async () => {
      const { f, sc } = setup(WS_BODY, OK, lock, () => json({ activityid: 'job-9' }, 200));
      expect(await sc.apply('ws')).toEqual({ job_id: 'job-9' });
      expect(f).toHaveBeenCalledTimes(4);
      // the token is set once, before the apply request; the apply request is retried only because IBM refused it as locked
      expect(f.mock.calls.filter((c) => String(c[0]).includes('/template_data/'))).toHaveLength(1);
      expect(f.mock.calls.filter((c) => String(c[0]).endsWith('/apply'))).toHaveLength(2);
    });
  });
});
