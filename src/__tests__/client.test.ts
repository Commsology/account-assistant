import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimSession, downloadDocument, downloadReport, getDocument, getRecords, postChat } from '../api/client';
import { AUDIT_RESULT, IBM_KEY, MODEL_KEY, SESSION_TOKEN, jsonResponse, sseResponse } from './helpers';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('downloadReport', () => {
  it('revokes the object URL after a delay, not straight after the click', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['x']), { status: 200 })));
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();
    await downloadReport(AUDIT_RESULT);
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });
});

describe('postChat', () => {
  it('sends {history, message, model, conversation_id} and no key headers', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => sseResponse([]));
    vi.stubGlobal('fetch', fetchMock);
    await postChat({ history: [], message: 'hi', model: 'claude', conversation_id: 'conv-1234-abcd' }, new AbortController().signal);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chat');
    expect(JSON.parse(init.body as string)).toEqual({ history: [], message: 'hi', model: 'claude', conversation_id: 'conv-1234-abcd' });
    expect(Object.keys(init.headers as object).sort()).toEqual(['Content-Type', 'X-AA-Session']);
    expect(JSON.stringify(init)).not.toContain(IBM_KEY);
    expect(JSON.stringify(init)).not.toContain(MODEL_KEY);
  });
});

describe('session token', () => {
  it('claims the token once, keeps it in sessionStorage, and sends it on every /api call', async () => {
    sessionStorage.clear();
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => (url === '/auth/token' ? jsonResponse({ token: 'tok-from-app' }) : jsonResponse({ records: [] })));
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([claimSession(), claimSession(), getRecords()]);
    await getRecords();
    expect(fetchMock.mock.calls.filter((c) => c[0] === '/auth/token')).toHaveLength(1);
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ method: 'POST' });
    expect(sessionStorage.getItem('aa.session')).toBe('tok-from-app');
    const api = fetchMock.mock.calls.filter((c) => String(c[0]).startsWith('/api/'));
    expect(api).toHaveLength(2);
    for (const c of api) expect((c[1] as RequestInit).headers).toMatchObject({ 'X-AA-Session': 'tok-from-app' });
  });

  it('uses a token already in sessionStorage without asking again', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ records: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await getRecords();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit).headers).toMatchObject({ 'X-AA-Session': SESSION_TOKEN });
  });

  it('says to open a new address when the token was already claimed elsewhere', async () => {
    sessionStorage.clear();
    vi.resetModules();
    const fresh = await import('../api/client');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'Open a new address from aa.' }, 401)));
    await expect(fresh.getRecords()).rejects.toMatchObject({ message: 'Open the address that aa printed, or run aa again.' });
  });
});

describe('local documents', () => {
  const files = { html: '/api/work/c1/as-is-vpc-x-v1.html', docx: '/api/work/c1/as-is-vpc-x-v1.docx', drawio: '/api/work/c1/as-is-vpc-x-v1.drawio' };
  const doc = { kind: 'local' as const, docKind: 'as-is' as const, files };
  it('opens the page with the session header', async () => {
    sessionStorage.setItem('aa.session', 'tok-1');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('<p>page</p>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await getDocument(doc)).toBe('<p>page</p>');
    expect(fetchMock.mock.calls[0][0]).toBe(files.html);
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'X-AA-Session': 'tok-1' });
  });
  it('downloads the Word file and the draw.io file by name', async () => {
    sessionStorage.setItem('aa.session', 'tok-1');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new Blob(['x']), { status: 200, headers: { 'Content-Disposition': 'attachment; filename="as-is-vpc-x-v1.docx"' } }));
    vi.stubGlobal('fetch', fetchMock);
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();
    await downloadDocument(doc, 'word');
    await downloadDocument(doc, 'diagram');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([files.docx, files.drawio]);
  });
});
