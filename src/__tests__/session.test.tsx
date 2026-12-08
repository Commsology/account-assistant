import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { AUDIT_RESULT, BOB_KEY, IBM_KEY, MODEL_KEY, OR_KEY, SESSION_BODY, SESSION_TOKEN, auditEvents, jsonResponse, sseResponse } from './helpers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headersOf = (c: unknown[]) => ((c[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>;

describe('session', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let session: unknown;
  beforeEach(() => {
    session = { ...SESSION_BODY, models: ['claude', 'openrouter'] };
    fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/session') return jsonResponse(session);
      if (url === '/api/chat') return sseResponse(auditEvents());
      if (url === '/api/report.xlsx' || url === '/api/report-diagram.docx' || url === '/api/report-diagram.drawio') return new Response(new Blob(['x']), { status: 200 });
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();
  });

  async function ask(text: string) {
    fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  }

  it('names the read-only identity the agent runs commands as (issue 218)', async () => {
    session = { ...SESSION_BODY, read_identity: { key: 'IC_API_KEY_READ', iam_id: 'iam-ServiceId-r1', name: 'aa-reader', service_id: true } };
    render(<App />);
    expect(await screen.findByText('Commands run as aa-reader (read-only)')).toBeTruthy();
  });

  it('renders no input with type="password" and no key field', async () => {
    const { container } = render(<App />);
    await screen.findByText('Test Account');
    expect(container.querySelector('input[type=password]')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
    expect(screen.queryByLabelText('IBM Cloud API key')).toBeNull();
    expect(screen.queryByLabelText('Anthropic API key')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('sends no key header on any call, and the session header on every /api call', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    await ask('Audit');
    fireEvent.click(await screen.findByRole('button', { name: 'Download full report' }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Account diagram (Word)' }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0] === '/api/report-diagram.docx')).toBe(true));
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const c of fetchMock.mock.calls) {
      const h = headersOf(c);
      expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain('x-ibm-api-key');
      expect(Object.keys(h).map((k) => k.toLowerCase())).not.toContain('x-model-key');
      if (String(c[0]).startsWith('/api/')) expect(h['X-AA-Session']).toBe(SESSION_TOKEN);
    }
    const report = fetchMock.mock.calls.find((c) => c[0] === '/api/report.xlsx')!;
    expect(JSON.parse((report[1] as RequestInit).body as string)).toEqual(AUDIT_RESULT);
  });

  it('claims the session token on load when the tab has none', async () => {
    sessionStorage.clear();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/auth/token') return jsonResponse({ token: 'claimed-token' });
      if (url === '/api/session') return jsonResponse(session);
      throw new Error(`unexpected ${url}`);
    });
    render(<App />);
    await screen.findByText('Test Account');
    expect(fetchMock.mock.calls[0]![0]).toBe('/auth/token');
    expect(headersOf(fetchMock.mock.calls.find((c) => c[0] === '/api/session')!)['X-AA-Session']).toBe('claimed-token');
    expect(sessionStorage.getItem('aa.session')).toBe('claimed-token');
  });

  it('the model picker shows only the models in the session', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    expect(screen.getByRole('button', { name: 'Use OpenRouter' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use Bob' })).toBeNull();
  });

  it('a model with no key is not offered, and a lone model has no picker', async () => {
    session = { ...SESSION_BODY, models: ['bob'] };
    render(<App />);
    await screen.findByText('Test Account');
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
    expect(screen.queryByText('Sonnet 5.5')).toBeNull();
    await ask('Hi');
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[0] === '/api/chat')).toBe(true));
    expect(JSON.parse((fetchMock.mock.calls.find((c) => c[0] === '/api/chat')![1] as RequestInit).body as string).model).toBe('bob');
  });

  describe('the Claude model choice', () => {
    const chatBodies = () => fetchMock.mock.calls.filter((c) => c[0] === '/api/chat').map((c) => JSON.parse((c[1] as RequestInit).body as string));

    it('shows the model answering, Sonnet by default, and offers the other two', async () => {
      render(<App />);
      await screen.findByText('Test Account');
      expect(screen.getByText('Sonnet 5.5')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Use Opus 5.5' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Use Haiku 5.5' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Use Sonnet 5.5' })).toBeNull();
    });

    it('follows the server default when it is not Sonnet', async () => {
      session = { ...SESSION_BODY, claude: { ...SESSION_BODY.claude, default: 'claude-haiku-5-5' } };
      render(<App />);
      await screen.findByText('Test Account');
      expect(screen.getByText('Haiku 5.5')).toBeTruthy();
      await ask('Hi');
      await waitFor(() => expect(chatBodies()).toHaveLength(1));
      expect(chatBodies()[0].claude_model).toBe('claude-haiku-5-5');
    });

    it('sends the default, then the picked model for a new task, and the old task keeps its own', async () => {
      render(<App />);
      await screen.findByText('Test Account');
      await ask('sonnet question');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Use Opus 5.5' }));
      expect(screen.getByText('Opus 5.5')).toBeTruthy();
      await ask('opus question');
      await waitFor(() => expect(chatBodies()).toHaveLength(2));
      fireEvent.click(screen.getByRole('button', { name: 'sonnet question' }));
      await ask('sonnet again');
      await waitFor(() => expect(chatBodies()).toHaveLength(3));
      expect(chatBodies().map((c) => c.claude_model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
    });

    it('does not send claude_model for another model, and shows no Claude picker on it', async () => {
      render(<App />);
      await screen.findByText('Test Account');
      fireEvent.click(screen.getByRole('button', { name: 'Use OpenRouter' }));
      expect(screen.queryByRole('button', { name: 'Use Opus 5.5' })).toBeNull();
      await ask('Hi');
      await waitFor(() => expect(chatBodies()).toHaveLength(1));
      expect(chatBodies()[0]).not.toHaveProperty('claude_model');
    });
  });

  it('sends the task id as conversation_id, the same for the same task and different for a new one', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    await ask('one');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy());
    await ask('two');
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/chat')).toHaveLength(2));
    fireEvent.click(screen.getAllByRole('button', { name: 'New task' }).at(-1)!);
    await ask('three');
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/chat')).toHaveLength(3));
    const ids = fetchMock.mock.calls
      .filter((c) => c[0] === '/api/chat')
      .map((c) => JSON.parse((c[1] as RequestInit).body as string).conversation_id as string);
    expect(ids[0]).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('a new task uses the current model; an old task keeps its own model', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    await ask('claude question');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Use OpenRouter' }));
    await ask('router question');
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/chat')).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'claude question' }));
    await ask('claude again');
    await waitFor(() => expect(fetchMock.mock.calls.filter((c) => c[0] === '/api/chat')).toHaveLength(3));
    const chats = fetchMock.mock.calls.filter((c) => c[0] === '/api/chat').map((c) => JSON.parse((c[1] as RequestInit).body as string));
    expect(chats.map((c) => c.model)).toEqual(['claude', 'openrouter', 'claude']);
    expect(chats[2].history.length).toBeGreaterThan(0);
  });

  it('keeps no key or token in localStorage, cookies or indexedDB', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const cookieSet = vi.fn();
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    Object.defineProperty(document, 'cookie', { configurable: true, get: desc.get, set: cookieSet });
    const idbOpen = typeof indexedDB !== 'undefined' ? vi.spyOn(indexedDB, 'open') : undefined;
    render(<App />);
    await screen.findByText('Test Account');
    await ask('Audit');
    await screen.findByRole('button', { name: 'Download full report' });
    expect(setItem).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
    if (idbOpen) expect(idbOpen).not.toHaveBeenCalled();
    for (const k of [IBM_KEY, MODEL_KEY, OR_KEY, BOB_KEY]) expect(document.body.innerHTML).not.toContain(k);
    delete (document as unknown as Record<string, unknown>).cookie;
  });

  it('shows "starting" until the app answers', async () => {
    let release!: () => void;
    fetchMock.mockImplementation(async () => {
      await new Promise<void>((r) => (release = r));
      return jsonResponse(session);
    });
    render(<App />);
    expect(await screen.findByText('Starting')).toBeTruthy();
    release();
    await screen.findByText('Test Account');
  });

  it('says which key is missing when no model has a key', async () => {
    session = { ...SESSION_BODY, models: [] };
    render(<App />);
    expect(await screen.findByText(/No model key found\. Set ANTHROPIC_API_KEY/)).toBeTruthy();
    expect(screen.queryByLabelText('Ask about this account')).toBeNull();
  });

  it('shows the app\'s words when the session cannot be loaded, and Try again loads it', async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ error: 'That IBM Cloud key was not accepted.' }, 401));
    render(<App />);
    expect(await screen.findByText('That IBM Cloud key was not accepted. Make a new key in IBM Cloud under Manage > Access (IAM) > API keys.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Test Account');
  });

  it('says the app cannot be reached when the request fails', async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    });
    render(<App />);
    expect(await screen.findByText(/The app can't be reached/)).toBeTruthy();
  });

  it('names the model when its key is refused on first use', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/session'
        ? jsonResponse(session)
        : sseResponse([{ event: 'error', data: { message: 'That Anthropic key was not accepted.', recoverable: false } }]),
    );
    render(<App />);
    await screen.findByText('Test Account');
    await ask('Hi');
    // Issue 206: the message says what to do.
    expect(
      await screen.findByText(
        'Your Claude key was not accepted. It may have expired or been deleted: make a new key at https://platform.claude.com/keys/api-keys, run aa setup on your laptop to store it, and start aa again. Or choose another model.',
      ),
    ).toBeTruthy();
  });
});
