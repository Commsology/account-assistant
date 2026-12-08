import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { DeployerAuth } from '../deploy/credential.js';
import { ProjectsError, createProjectsClient } from '../deploy/projects.js';
import { readSchematicsJobError } from '../deploy/custom/schematics-log.js';

const TOKEN = 'FAKE-TOKEN-zq7Xv9-distinctive';
const auth: DeployerAuth = { token: async () => TOKEN, refreshToken: async () => 'refresh', apiKey: () => 'user-key', configured: () => true };
const fixture = JSON.parse(readFileSync(new URL('./fixtures/projects-config-validated.json', import.meta.url), 'utf-8'));

function setup(reply: (url: string, init: RequestInit) => Response = () => new Response('{}', { status: 200 })) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return reply(String(url), init ?? {});
  });
  return { calls, client: createProjectsClient(auth, { fetch: fetchFn as unknown as typeof fetch }) };
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const B = 'https://projects.api.cloud.ibm.com/v1/projects';

describe('projects client calls', () => {
  it('every method uses its path, verb, bearer token and user agent', async () => {
    const { client, calls } = setup(() => json({ id: 'c1', version: 2, state: 'draft', resources: [] }));
    await client.createConfig('p', { name: 'c', locator: 'loc', inputs: { a: 1 }, apiKey: 'user-key' });
    await client.updateInputs('p', 'c', { a: 2 });
    await client.validate('p', 'c');
    await client.approve('p', 'c', 'ok');
    await client.deploy('p', 'c');
    await client.undeploy('p', 'c');
    await client.getConfig('p', 'c');
    await client.resources('p', 'c');
    await client.deleteConfig('p', 'c');
    expect(calls.map((c) => `${c.init.method} ${c.url.replace(B, '')}`)).toEqual([
      'POST /p/configs',
      'PATCH /p/configs/c',
      'POST /p/configs/c/validate',
      'POST /p/configs/c/approve',
      'POST /p/configs/c/deploy',
      'POST /p/configs/c/undeploy',
      'GET /p/configs/c',
      'GET /p/configs/c/resources',
      'DELETE /p/configs/c',
    ]);
    for (const c of calls) {
      const h = c.init.headers as Record<string, string>;
      expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(h['User-Agent']).toMatch(/^account-assistant/);
    }
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      definition: { name: 'c', locator_id: 'loc', inputs: { a: 1 }, authorizations: { method: 'api_key', api_key: 'user-key' } },
    });
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ definition: { inputs: { a: 2 } } });
    expect(calls[2].init.body).toBeUndefined();
    expect(JSON.parse(String(calls[3].init.body))).toEqual({ comment: 'ok' });
  });

  it('createConfig sends the description when given', async () => {
    const { client, calls } = setup(() => json({ id: 'c1', version: 1 }));
    await client.createConfig('p', { name: 'aa-d-1', description: 'My app', locator: 'l', inputs: {}, apiKey: 's' });
    expect(JSON.parse(String(calls[0].init.body)).definition).toMatchObject({ name: 'aa-d-1', description: 'My app' });
  });

  it('createConfig sends the key as the literal api_key', async () => {
    const { client, calls } = setup(() => json({ id: 'c1', version: 1 }));
    await client.createConfig('p', { name: 'c', locator: 'l', inputs: {}, apiKey: 'KEY-literal-1' });
    expect(JSON.parse(String(calls[0].init.body)).definition.authorizations).toEqual({ method: 'api_key', api_key: 'KEY-literal-1' });
  });

  it('no error or answer from Projects carries the key, even when Projects echoes the configuration', async () => {
    const KEY = 'KEY-echo-zq7Xv9';
    const echo = { errors: [{ message: 'bad config' }], definition: { authorizations: { method: 'api_key', api_key: KEY } } };
    const { client } = setup(() => json(echo, 400));
    const err = await client.createConfig('p', { name: 'c', locator: 'l', inputs: {}, apiKey: KEY }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProjectsError);
    expect(JSON.stringify([(err as Error).message, (err as Error).stack])).not.toContain(KEY);
    const withKeyText = setup(() => new Response(`oops ${KEY}`, { status: 500 }));
    const err2 = await withKeyText.client.createConfig('p', { name: 'c', locator: 'l', inputs: {}, apiKey: KEY }).catch((e: Error) => e);
    expect((err2 as Error).message).not.toContain(KEY);
    const view = await setup(() => json({ state: 'draft', version: 1, definition: echo.definition })).client.getConfig('p', 'c');
    expect(JSON.stringify(view)).not.toContain(KEY);
  });

  it('drops the held key from any Projects error, on every call, even as plain text in the message', async () => {
    const HELD = 'heldkey-plain-text-31';
    const held: DeployerAuth = { ...auth, apiKey: () => HELD };
    const client = (reply: () => Response) => createProjectsClient(held, { fetch: (async () => reply()) as unknown as typeof fetch });
    const fail = () => json({ errors: [{ message: `The key ${HELD} is not valid for this project` }] }, 400);
    for (const call of [(c: ReturnType<typeof client>) => c.validate('p', 'c'), (c: ReturnType<typeof client>) => c.deleteProject('p'), (c: ReturnType<typeof client>) => c.createProject({ name: 'n', resourceGroup: 'aa-d-1' })]) {
      const err = (await call(client(fail)).catch((e: Error) => e)) as Error;
      expect(err).toBeInstanceOf(ProjectsError);
      expect(err.message).toContain('is not valid for this project');
      expect(JSON.stringify([err.message, err.stack])).not.toContain(HELD);
    }
    const view = await client(() => json({ state: 'validating_failed', version: 1, last_validated: { result: 'failed', job: { summary: { message: `plan failed with ${HELD}` } } } })).getConfig('p', 'c');
    expect(JSON.stringify(view)).not.toContain(HELD);
  });

  it('updateInputs returns the new version', async () => {
    const { client } = setup(() => json({ version: 5 }));
    expect(await client.updateInputs('p', 'c', {})).toEqual({ version: 5 });
  });

  it('createConfig refuses ibmcloud_api_key before any call', async () => {
    const { client, calls } = setup();
    await expect(
      client.createConfig('p', { name: 'c', locator: 'l', inputs: { ibmcloud_api_key: 'x' }, apiKey: 's' }),
    ).rejects.toThrow(/ibmcloud_api_key/);
    expect(calls).toHaveLength(0);
  });
});

describe('getConfig', () => {
  it('maps the real last_validated into a Preview', async () => {
    const { client } = setup(() => json(fixture));
    const view = await client.getConfig('p', 'c');
    expect(view).toMatchObject({
      state: 'validated',
      version: 1,
      preview: { add: 15, update: 0, destroy: 0, monthly_cost: '0', currency: 'USD', validated_at: '2026-11-02T06:56:11.492Z', validated_version: 1 },
    });
    expect(view.preview?.resources).toHaveLength(15);
    expect(view.preview?.resources[0]).toBe('ibm_is_network_acl.network_acl');
    // The Code Risk Analyzer ran no checks (total "0"), so no compliance figures are reported.
    expect(view.preview?.compliance).toBeUndefined();
    expect(view.error).toBeUndefined();
  });

  it('reads compliance counts that arrive as strings, when checks ran', async () => {
    const lv = { job: { summary: { plan_summary: { add: 1 } } }, cra_logs: { summary: { total: '13', passed: '10', failed: '2', skipped: '1' } } };
    const { client } = setup(() => json({ state: 'validated', version: 2, last_validated: lv }));
    expect((await client.getConfig('p', 'c')).preview?.compliance).toEqual({ passed: 10, failed: 2, skipped: 1 });
  });

  it('has no preview before validation, and reports config_error', async () => {
    const { client } = setup(() => json({ state: 'draft', version: 1, config_error: { message: 'bad input' } }));
    expect(await client.getConfig('p', 'c')).toEqual({ state: 'draft', version: 1, error: 'bad input' });
  });

  it('reads the IBM error text of a failed deploy job when the config carries no config_error', async () => {
    const lastDeployed = { result: 'failed', job: { summary: { apply_messages: { error_messages: [{ error: 'Error: quota exceeded for ibm_is_vpc.vpc' }, 'Error: second thing' as unknown as object] } } } };
    const { client } = setup(() => json({ state: 'deploying_failed', version: 3, last_deployed: lastDeployed }));
    const view = await client.getConfig('p', 'c');
    expect(view.error).toContain('Error: quota exceeded for ibm_is_vpc.vpc');
    expect(view.error).toContain('Error: second thing');
  });

  it('reads the error text of a failed undeploy job', async () => {
    const lastUndeployed = { result: 'failed', job: { summary: { destroy_messages: { error_messages: [{ message: 'Error: vpc still has subnets' }] } } } };
    const { client } = setup(() => json({ state: 'undeploying_failed', version: 3, last_undeployed: lastUndeployed }));
    expect((await client.getConfig('p', 'c')).error).toContain('Error: vpc still has subnets');
  });

  it('prefers config_error over job messages, and ignores job messages of a job that did not fail', async () => {
    const lastDeployed = { result: 'failed', job: { summary: { apply_messages: { error_messages: [{ error: 'job text' }] } } } };
    const a = setup(() => json({ state: 'deploying_failed', version: 3, config_error: { message: 'config text' }, last_deployed: lastDeployed }));
    expect((await a.client.getConfig('p', 'c')).error).toBe('config text');
    const b = setup(() => json({ state: 'deployed', version: 3, last_deployed: { ...lastDeployed, result: 'succeeded' } }));
    expect((await b.client.getConfig('p', 'c')).error).toBeUndefined();
  });

  it('projects reads the Schematics job behind a failed deploy', async () => {
    const lastDeployed = { result: 'failed', job: { id: 'j-1', summary: {} } };
    const log = 'Plan: 1 to add\nError: creating subnet: quota exceeded\n  with ibm_is_subnet.x\n';
    const { client, calls } = setup((url) => {
      if (url.startsWith('https://eu-de.schematics.cloud.ibm.com/v2/jobs/j-1/logs')) return json({ job_id: 'j-1', details: log });
      return json({ state: 'deploying_failed', version: 3, last_deployed: lastDeployed });
    });
    const view = await client.getConfig('p', 'c');
    expect(view.error).toContain('quota exceeded');
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('a Schematics log that cannot be read leaves the plain failure', async () => {
    const { client } = setup((url) =>
      url.includes('schematics') ? new Response('nope', { status: 403 }) : json({ state: 'deploying_failed', version: 3, last_deployed: { result: 'failed', job: { id: 'j-1' } } }),
    );
    expect((await client.getConfig('p', 'c')).error).toBe('IBM gave no reason. Projects configuration c, job j-1.');
  });

  it('reads a reason that is only in the summary messages of the last deploy job', async () => {
    const lastDeployed = { result: 'failed', job: { id: 'j-9', summary: { messages: [{ message: 'Error: subnet quota reached in us-south' }] } } };
    const { client } = setup((url) => (url.includes('schematics') ? new Response('nope', { status: 403 }) : json({ state: 'deploying_failed', version: 3, last_deployed: lastDeployed })));
    expect((await client.getConfig('p', 'c')).error).toBe('Error: subnet quota reached in us-south');
  });

  it('names the configuration and job when IBM gave no reason, and says unknown when there is no job', async () => {
    const a = setup((url) => (url.includes('schematics') ? new Response('nope', { status: 403 }) : json({ state: 'deploying_failed', version: 3, last_deployed: { result: 'failed', job: { id: 'j-2', summary: {} } } })));
    expect((await a.client.getConfig('p', 'cfg-1')).error).toBe('IBM gave no reason. Projects configuration cfg-1, job j-2.');
    const b = setup(() => json({ state: 'deploying_failed', version: 3 }));
    expect((await b.client.getConfig('p', 'cfg-1')).error).toBe('IBM gave no reason. Projects configuration cfg-1, job unknown.');
  });

  it('names the job of the action that failed, not an older one', async () => {
    const { client } = setup((url) =>
      url.includes('schematics')
        ? new Response('nope', { status: 403 })
        : json({ state: 'validating_failed', version: 3, last_deployed: { result: 'failed', job: { id: 'old-deploy' } }, last_validated: { result: 'failed', job: { id: 'v-1' } } }),
    );
    expect((await client.getConfig('p', 'cfg-1')).error).toBe('IBM gave no reason. Projects configuration cfg-1, job v-1.');
  });

  it('stores a reason with an apikey-shaped string redacted', async () => {
    const key = 'AbCdEf0123456789AbCdEf0123456789AbCdEf012345';
    const { client } = setup(() => json({ state: 'deploying_failed', version: 3, config_error: { message: `Error: auth failed. apikey: ${key}` } }));
    const error = (await client.getConfig('p', 'c')).error!;
    expect(error).toContain('auth failed');
    expect(error).not.toContain(key);
  });

  // An unlabelled token, so only the length patterns of redactSecrets can catch it.
  const TOKEN44 = 'Qw3rTy7UiOp9AsDfGh2JkLzXcVbNm4QwErTyUiOp5AsD';
  const filler = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);

  it('caps the config\'s own error text at 1500 characters', async () => {
    const { client } = setup(() => json({ state: 'deploying_failed', version: 3, config_error: { message: `Error: ${filler(5000)}` } }));
    const error = (await client.getConfig('p', 'c')).error!;
    expect(error.startsWith('Error: word')).toBe(true);
    expect(error.length).toBeLessThanOrEqual(1500);
  });

  it('keeps no part of a token that crosses the length cap in a job\'s error messages', async () => {
    const message = `${filler(1480)}${TOKEN44} end`;
    const lastDeployed = { result: 'failed', job: { id: 'j-1', summary: { apply_messages: { error_messages: [message] } } } };
    const { client } = setup(() => json({ state: 'deploying_failed', version: 3, last_deployed: lastDeployed }));
    const error = (await client.getConfig('p', 'c')).error!;
    expect(error.length).toBeLessThanOrEqual(1500);
    expect(error).not.toContain(TOKEN44.slice(0, 20));
  });

  it('reads a 5 MB Schematics job log quickly and keeps no part of a key that crosses the margin', async () => {
    const keys = `${TOKEN44} `.repeat(37);
    const log = `Error: boom\n${keys}${TOKEN44} ${'a-'.repeat(2_500_000)}\n`;
    const fetchFn = vi.fn(async () => json({ details: log })) as unknown as typeof fetch;
    const t = Date.now();
    const error = (await readSchematicsJobError(fetchFn, 't', 'j-1', 'eu-de'))!;
    expect(Date.now() - t).toBeLessThan(2000);
    expect(error.startsWith('Error: boom')).toBe(true);
    expect(error.length).toBeLessThanOrEqual(1500);
    expect(error).not.toMatch(/[A-Za-z0-9]{20}/);
  });

  it('stores a 5 MB config error or job error message quickly, capped', async () => {
    // 5 MB of 1000-character runs of word characters and hyphens, the shape that made key removal slow.
    const huge = `Error: ${`${'a-'.repeat(500)} `.repeat(5_000)}`;
    const lastDeployed = { result: 'failed', job: { id: 'j-1', summary: { apply_messages: { error_messages: [huge] } } } };
    for (const body of [{ config_error: { message: huge } }, { last_deployed: lastDeployed }]) {
      const { client } = setup(() => json({ state: 'deploying_failed', version: 3, ...body }));
      const t = Date.now();
      const error = (await client.getConfig('p', 'c')).error!;
      expect(Date.now() - t).toBeLessThan(2000);
      expect(error.startsWith('Error: ')).toBe(true);
      expect(error.length).toBeLessThanOrEqual(1500);
    }
  });

  it('keeps no part of a token that crosses the length cap in a Schematics job log', async () => {
    const log = `Error: boom\n${filler(1468)}${TOKEN44} end\n`;
    const fetchFn = vi.fn(async () => json({ details: log })) as unknown as typeof fetch;
    const error = (await readSchematicsJobError(fetchFn, 't', 'j-1', 'eu-de'))!;
    expect(error.startsWith('Error: boom')).toBe(true);
    expect(error.length).toBeLessThanOrEqual(1500);
    expect(error).not.toContain(TOKEN44.slice(0, 20));
  });

  it('leaves optional cost and compliance absent', async () => {
    const { client } = setup(() =>
      json({ state: 'validated', version: 2, last_validated: { validated_at: 't', job: { summary: { plan_summary: { add: 1, update: 0, destroy: 0 } } } } }),
    );
    const view = await client.getConfig('p', 'c');
    expect(view.preview).toEqual({ add: 1, update: 0, destroy: 0, resources: [], validated_at: 't', validated_version: 2 });
  });
});

describe('approve', () => {
  it('treats 304 with an empty body (already approved) as success', async () => {
    const { client } = setup(() => new Response(null, { status: 304 }));
    await expect(client.approve('p', 'c', 'ok')).resolves.toBeUndefined();
  });
  it('still refuses other failures', async () => {
    const { client } = setup(() => json({ message: 'no' }, 409));
    await expect(client.approve('p', 'c', 'ok')).rejects.toBeInstanceOf(ProjectsError);
  });
});

describe('resources', () => {
  it('maps resource items', async () => {
    const { client } = setup(() => json({ resources: [{ resource_crn: 'crn:1', resource_type: 'vpc' }, { id: 'x' }] }));
    expect(await client.resources('p', 'c')).toEqual([
      { id: 'crn:1', crn: 'crn:1', type: 'vpc' },
      { id: 'x', crn: '', type: 'unknown' },
    ]);
  });
});

describe('getConfig undeployed', () => {
  it('maps last_undeployed.result', async () => {
    const { client } = setup(() => json({ state: 'undeploying', version: 2, last_undeployed: { result: 'succeeded' } }));
    expect((await client.getConfig('p', 'c')).undeployed).toEqual({ result: 'succeeded' });
  });
  it('has no undeployed when the config never ran one', async () => {
    const { client } = setup(() => json({ state: 'draft', version: 2 }));
    expect((await client.getConfig('p', 'c')).undeployed).toBeUndefined();
  });
});

describe('resources unknown', () => {
  it('an answer without a resources list is an error, never an empty list', async () => {
    const { client } = setup(() => json({ id: 'c1' }));
    await expect(client.resources('p', 'c')).rejects.toThrow(/no resources/);
  });
});

describe('errors', () => {
  it('uses IBM message and never the token', async () => {
    const { client } = setup(() => json({ errors: [{ message: 'Project name taken' }] }, 409));
    const e = await client.deleteConfig('p', 'c').catch((x) => x);
    expect(e).toBeInstanceOf(ProjectsError);
    expect(e.status).toBe(409);
    expect(e.message).toContain('Project name taken');
    expect(e.message).not.toContain(TOKEN);
  });

  it('does not quote a non-JSON body', async () => {
    const { client } = setup(() => new Response(`<html>${TOKEN} secret page</html>`, { status: 502 }));
    const e = await client.deleteConfig('p', 'c').catch((x) => x);
    expect(e).toBeInstanceOf(ProjectsError);
    expect(e.status).toBe(502);
    expect(e.message).not.toContain('secret page');
    expect(e.message).not.toContain(TOKEN);
  });
});

describe('unusable 2xx answers and timeouts', () => {
  const cases: [string, () => Response][] = [
    ['empty', () => new Response('', { status: 200 })],
    ['non-JSON', () => new Response('<html>oops</html>', { status: 200 })],
  ];
  for (const [label, reply] of cases) {
    it(`${label} body is a ProjectsError for createConfig and getConfig`, async () => {
      const { client } = setup(reply);
      const errs = await Promise.all([
        client.createConfig('p', { name: 'c', locator: 'l', inputs: {}, apiKey: 's' }).catch((x) => x),
        client.getConfig('p', 'c').catch((x) => x),
      ]);
      for (const e of errs) {
        expect(e).toBeInstanceOf(ProjectsError);
        expect(e.status).toBe(200);
        expect(e.message).not.toContain('oops');
      }
    });
  }

  it('a missing id, version or state is refused', async () => {
    const { client } = setup(() => json({}));
    await expect(client.updateInputs('p', 'c', {})).rejects.toBeInstanceOf(ProjectsError);
    await expect(client.getConfig('p', 'c')).rejects.toBeInstanceOf(ProjectsError);
    const s2 = setup(() => json({ id: 'c1' }));
    await expect(s2.client.createConfig('p', { name: 'c', locator: 'l', inputs: {}, apiKey: 's' })).rejects.toBeInstanceOf(ProjectsError);
  });

  it('the key guard ignores case', async () => {
    const { client, calls } = setup();
    for (const k of ['IBMCLOUD_API_KEY', 'Ibmcloud_Api_Key']) {
      await expect(client.createConfig('p', { name: 'c', locator: 'l', inputs: { [k]: 'x' }, apiKey: 's' })).rejects.toThrow(/ibmcloud_api_key/);
    }
    expect(calls).toHaveLength(0);
  });

  it('a timeout becomes ProjectsError status 0', async () => {
    const { client } = setup(() => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    const e = await client.deleteConfig('p', 'c').catch((x) => x);
    expect(e).toBeInstanceOf(ProjectsError);
    expect(e.status).toBe(0);
    expect(e.message).toBe('IBM Cloud Projects did not answer in time.');
  });
});

describe('readSchematicsJobError', () => {
  const block = (n: number) => `Error: thing ${n} failed\n  with res.${n}\n  on main.tf line ${n}\n`;
  it('log tail keeps only error lines', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `info line ${i}`);
    lines.splice(50, 0, ...block(1).split('\n'));
    lines.splice(300, 0, ...block(2).split('\n'));
    const fetchFn = vi.fn(async () => json({ details: lines.join('\n') })) as unknown as typeof fetch;
    const out = await readSchematicsJobError(fetchFn, TOKEN, 'j-1', 'eu-de');
    expect(out).toContain('Error: thing 1 failed');
    expect(out).toContain('on main.tf line 2');
    expect(out).not.toContain('info line');
    expect(out!.length).toBeLessThanOrEqual(1500);
  });
  it('removes secrets from the error lines', async () => {
    const log = 'Error: bad input\n  ibmcloud_api_key = "AbCdEf0123456789AbCdEf0123456789AbCdEf01"\n  password: hunter2\n  quota exceeded\n';
    const out = await readSchematicsJobError((async () => json({ details: log })) as unknown as typeof fetch, TOKEN, 'j', 'eu-de');
    expect(out).toContain('quota exceeded');
    expect(out).not.toContain('AbCdEf0123456789');
    expect(out).not.toContain('hunter2');
  });
  it('uses the us location, and reads a plain-text log', async () => {
    const fetchFn = vi.fn(async () => new Response('Error: boom', { status: 200 }));
    expect(await readSchematicsJobError(fetchFn as unknown as typeof fetch, TOKEN, 'j/2', 'us')).toBe('Error: boom');
    expect(String(fetchFn.mock.calls[0]![0])).toBe('https://us.schematics.cloud.ibm.com/v2/jobs/j%2F2/logs');
  });
  it('is undefined with no error lines, on a failed call, or on a network error', async () => {
    expect(await readSchematicsJobError((async () => json({ details: 'all fine' })) as unknown as typeof fetch, TOKEN, 'j', 'eu-de')).toBeUndefined();
    expect(await readSchematicsJobError((async () => new Response('x', { status: 500 })) as unknown as typeof fetch, TOKEN, 'j', 'eu-de')).toBeUndefined();
    expect(await readSchematicsJobError((async () => { throw new Error('down'); }) as unknown as typeof fetch, TOKEN, 'j', 'eu-de')).toBeUndefined();
  });
});
