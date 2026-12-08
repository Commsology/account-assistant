import { KEYS_URL, bearer, routeJwks } from './iam-token-helper.js';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../deploy/scenes.js', async (orig) => ({
  ...(await orig<typeof import('../deploy/scenes.js')>()),
  plannedScene: () => { throw new Error('boom planned'); },
  asBuiltScene: () => { throw new Error('boom built'); },
}));

import { createApp } from '../app.js';
import { renderAsBuilt } from '../deploy/asbuilt.js';
import { SEC_ITEMS } from '../deploy/design.js';
import { renderSdd } from '../deploy/sdd.js';
import { DeployService } from '../deploy/service.js';
import { createMemoryStore } from '../store/memory.js';
import type { Deployment } from '../deploy/types.js';
import type { Entry } from '../corpus/types.js';

const entry = { id: 'e', title: 'T', type: 'deployable', verification: 'documented', source: { kind: 'catalog', url: 'https://x.example/o' }, flavors: [] } as unknown as Entry;
const ab = { written: 'w', resources: [], missing_from_plan: [], not_in_plan: [], access: [], day2: [] };
const d: Deployment = {
  id: 'd-1', iam_id: 'IBMid-a', created: 't', entry_id: 'e', flavor: 'f', locator: 'l', name: 'App', region: 'eu-de', resource_group: 'rg', inputs: {}, state: 'deployed', as_built: [ab],
  sdd: [{ version: 1, config_version: 1, written: 't', design: { intent: 'i', requirements: [], settings_explained: [], operations: [], decisions: [], security_ops: SEC_ITEMS.map((item) => ({ item, provided: 'by the package' as const, note: 'n' })) } }],
};

describe('a diagram failure never fails the document', () => {
  it('both pages still render, with a paragraph in place of the diagram', () => {
    for (const html of [renderSdd(d, 1, entry), renderAsBuilt(d, entry)]) {
      expect(html).toContain('The diagram could not be drawn for this document.');
      expect(html).not.toContain('<img');
    }
  });
  it('the download answers 500 with a plain message', async () => {
    const store = createMemoryStore();
    await store.putDeployment(d);
    const corpus = { ready: async () => undefined, get: () => entry };
    const net = async (input: string | URL | Request, _init: RequestInit = {}) => {
      const url = String(input);
      if (url === KEYS_URL) return routeJwks.fetch(url);
      throw new Error(url);
    };
    const deploy = new DeployService({ appAccount: 'a',  projects: {} as never, auth: { configured: () => true, apiKey: () => 's', token: async () => 't', refreshToken: async () => 'r' }, store, corpus });
    const app = createApp({ staticDir: '/nonexistent', fetch: net as unknown as typeof fetch, store, secret: Buffer.alloc(32, 5), deploy, corpus: corpus as never });
    for (const p of ['/api/deployments/d-1/sdd/1/diagram', '/api/deployments/d-1/as-built/1/diagram']) {
      const r = await request(app).get(p).set('Authorization', bearer('key-a'));
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: 'The diagram could not be drawn.' });
    }
  });
});
