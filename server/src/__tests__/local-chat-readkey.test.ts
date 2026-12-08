// Issue 218 review L2: the laptop chat route never falls back to the user's own key for the tools.
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { localChatRouter, type ChatDeps } from '../routes/chat.js';

describe('localChatRouter without the read key', () => {
  it('refuses with a server error and never starts the model', async () => {
    const claude = vi.fn();
    const deps = { chatByModel: { claude, openrouter: vi.fn(), bob: vi.fn() }, fetch: vi.fn() } as unknown as ChatDeps;
    const app = express();
    app.use(express.json());
    app.use('/api', localChatRouter(deps, { ibm: 'fake-write-key', anthropic: 'fake-model-key' } as never));
    app.use((_e: unknown, _q: express.Request, res: express.Response, _n: express.NextFunction) => {
      res.status(500).json({ error: 'x' });
    });
    const res = await request(app).post('/api/chat').send({ history: [], message: 'hi', conversation_id: 'conv-1234' });
    expect(res.status).toBe(500);
    expect(claude).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
  });
});
