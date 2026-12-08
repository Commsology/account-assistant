import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { SESSION_BODY, SESSION_TOKEN, auditEvents, jsonResponse, sseResponse } from './helpers';
import type { SSEEvent } from '../../server/src/model/sse-types';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function signIn() {
  render(<App />);
  await screen.findByText('Test Account');
}

function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
}

describe('Conversation', () => {
  let chatBodies: { history: unknown[]; message: string }[];
  let chatResponses: (() => Response)[];
  let abortHook: (() => void) | undefined;

  beforeEach(() => {
    chatBodies = [];
    chatResponses = [];
    abortHook = undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/session') return jsonResponse(SESSION_BODY);
        if (url === '/api/chat') {
          chatBodies.push(JSON.parse(init!.body as string));
          init!.signal?.addEventListener('abort', () => abortHook?.());
          return chatResponses.shift()!();
        }
        throw new Error(`unexpected ${url}`);
      }),
    );
  });

  it('header reads "IBM Cloud Account Assistant"', async () => {
    await signIn();
    const header = screen.getByRole('banner');
    expect(header.textContent!.replace(/\s+/g, ' ')).toContain('IBM Cloud Account Assistant');
    expect(screen.getByText('Claude')).toBeTruthy();
    expect(screen.queryByText('Reports')).toBeNull();
    // Records stays on the left side; the laptop has no Permissions page.
    expect(screen.queryByRole('button', { name: 'Permissions' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Records' })).toBeTruthy();
  });

  it('does not make the whole scroll area a live region, so streamed text is not read out piece by piece', async () => {
    await signIn();
    const list = screen.getByLabelText('Conversation').querySelector('.conversation__scroll');
    expect(list?.getAttribute('aria-live')).toBeNull();
  });

  it('announces only the finished answer, in a separate hidden polite status', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'Two VPCs.' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    const status = screen.getByLabelText('Conversation').querySelector('.conversation__announce');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.classList.contains('cds--visually-hidden')).toBe(true);
    expect(status?.textContent).toBe('');
    ask('Hi');
    await waitFor(() => expect(status?.textContent).toBe('Two VPCs.'));
  });

  it('shows the cost in Bobcoins when the usage event carries them', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.0213 } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('Hi');
    await screen.findByText('Estimated model cost: 0.021 Bobcoins');
  });

  it('shows the cost of this answer under it, in Bobcoins for Bob and in dollars otherwise', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'Two VPCs.' } },
        { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: 0, bobcoins: 0.0213 } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'Three.' } },
        { event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.123 } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('Hi');
    await screen.findByText('This answer: 0.021 Bobcoins');
    ask('Again');
    await screen.findByText('This answer: $0.12');
  });

  it('sends the spending limit and what the conversation has spent, so a run that reaches the limit is recorded', async () => {
    chatResponses.push(() => sseResponse([{ event: 'usage', data: { input_tokens: 1, output_tokens: 1, cost_usd: 0.5 } }, { event: 'done', data: { turn_count: 1 } }]));
    chatResponses.push(() => sseResponse([{ event: 'done', data: { turn_count: 1 } }]));
    await signIn();
    ask('One');
    await screen.findByText('Estimated model cost: $0.50');
    ask('Two');
    await waitFor(() => expect(chatBodies).toHaveLength(2));
    expect(chatBodies[0]).toMatchObject({ spend_limit_usd: 5, spent_usd: 0 });
    expect(chatBodies[1]).toMatchObject({ spend_limit_usd: 5, spent_usd: 0.5 });
  });

  it('names the model that answered next to the cost', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'usage', data: { input_tokens: 10, output_tokens: 5, cost_usd: 0.123, model: 'claude-sonnet-5-5' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('Hi');
    await screen.findByText('Estimated model cost: $0.12 (Sonnet 5.5)');
  });

  it('appends history_append messages unchanged for the next request', async () => {
    const first = auditEvents();
    const appended = (first.find((e) => e.event === 'history_append') as Extract<SSEEvent, { event: 'history_append' }>).data.messages;
    chatResponses.push(() => sseResponse(first));
    chatResponses.push(() =>
      sseResponse([
        { event: 'history_append', data: { messages: [{ role: 'user', content: 'More' }] } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('Audit this account');
    await screen.findByText('Estimated model cost: $0.01');
    ask('More');
    await waitFor(() => expect(chatBodies).toHaveLength(2));
    expect(chatBodies[0]).toEqual({ history: [], message: 'Audit this account', model: 'claude', claude_model: 'claude-sonnet-5-5', spend_limit_usd: 5, spent_usd: 0, conversation_id: expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/) });
    expect(chatBodies[1].history).toEqual(appended);
    expect(chatBodies[1].message).toBe('More');
  });

  it('shows an "Open the design" button for a document event, and opens the design in a sandboxed frame', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'document', data: { deployment_id: 'd-1', kind: 'sdd', version: 2, title: 'Design for My app' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    const seen: { url: string; headers: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/deployments/d-1/sdd/2') {
        seen.push({ url, headers: init?.headers });
        return new Response('<html><body><h2>Settings</h2></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return base(url, init);
    }));
    await signIn();
    ask('Write the design');
    fireEvent.click(await screen.findByRole('button', { name: 'Open the design (version 2)' }));
    const frame = (await screen.findByTitle('Design for My app')) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('');
    await waitFor(() => expect(frame.getAttribute('srcdoc')).toContain('<h2>Settings</h2>'));
    expect(seen[0].headers).toEqual({ 'X-AA-Session': SESSION_TOKEN });
    fireEvent.click(screen.getByRole('link', { name: 'Conversation' }));
    expect(await screen.findByLabelText('Ask about this account')).toBeTruthy();
  });

  it('shows an "Open the as-is record" button for a local_document event and opens it from the work folder', async () => {
    const files = { html: '', docx: '', drawio: '' };
    chatResponses.push(() => {
      // The links name this conversation, as the app builds them.
      const conv = (chatBodies.at(-1) as unknown as { conversation_id: string }).conversation_id;
      for (const k of ['html', 'docx', 'drawio'] as const) files[k] = `/api/work/${conv}/as-is-vpc-x-v1.${k}`;
      return sseResponse([
        { event: 'local_document', data: { kind: 'as-is', title: 'As-is record of VPC x', files } },
        { event: 'done', data: { turn_count: 1 } },
      ]);
    });
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    const seen: { url: string; headers: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === files.html && files.html !== '') {
        seen.push({ url, headers: init?.headers });
        return new Response('<html><body><h2>Overview</h2></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      return base(url, init);
    }));
    await signIn();
    ask('Write an as-is record');
    fireEvent.click(await screen.findByRole('button', { name: 'Open the as-is record' }));
    const frame = (await screen.findByTitle('As-is record of VPC x')) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('');
    await waitFor(() => expect(frame.getAttribute('srcdoc')).toContain('<h2>Overview</h2>'));
    expect(seen[0].headers).toEqual({ 'X-AA-Session': SESSION_TOKEN });
  });

  it('shows an error in the document view when the design cannot be fetched', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'document', data: { deployment_id: 'd-1', kind: 'sdd', version: 1, title: 'Design for X' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) =>
      url.startsWith('/api/deployments/') ? jsonResponse({ error: 'No such design.' }, 404) : base(url, init)));
    await signIn();
    ask('Write the design');
    fireEvent.click(await screen.findByRole('button', { name: 'Open the design (version 1)' }));
    await screen.findByText(/No such design\./);
  });

  it('renders markdown, a tool row with the unchecked tag, and the audit tiles', async () => {
    chatResponses.push(() => sseResponse(auditEvents()));
    await signIn();
    ask('Audit this account');
    expect((await screen.findByText('412', { selector: 'strong' })).tagName).toBe('STRONG');
    expect(screen.getByText('audit_account')).toBeTruthy();
    expect(screen.getByText(/Not checked: region ca-mon/)).toBeTruthy();
    expect(screen.getAllByTestId('audit-tile')).toHaveLength(5);
    // task is titled by its first question
    expect(screen.getAllByText('Audit this account').length).toBeGreaterThan(0);
  });

  it('does not render raw HTML from the model', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'hi <img src=x onerror=alert(1)> there' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('x');
    await screen.findByText(/there/, { selector: '.msg *' });
    expect(document.querySelector('img')).toBeNull();
  });

  it('keeps a refused question visible with its error but out of history', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'error', data: { message: 'That request was refused.', recoverable: false } },
        { event: 'history_append', data: { messages: [] } },
        { event: 'done', data: { turn_count: 0 } },
      ]),
    );
    chatResponses.push(() => sseResponse([{ event: 'done', data: { turn_count: 0 } }]));
    await signIn();
    ask('bad question');
    expect(await screen.findByText('That request was refused.')).toBeTruthy();
    expect(screen.getAllByText('bad question').length).toBeGreaterThan(0);
    ask('next');
    await waitFor(() => expect(chatBodies).toHaveLength(2));
    expect(chatBodies[1].history).toEqual([]);
  });

  it('shows the too-long message on 413', async () => {
    chatResponses.push(() => jsonResponse({ error: 'too big' }, 413));
    await signIn();
    ask('q');
    expect(await screen.findByText('This conversation is too long to continue. Start a new task.')).toBeTruthy();
  });

  it('shows a JSON error from the server inline', async () => {
    chatResponses.push(() => jsonResponse({ error: 'Sign in again: a key is missing.' }, 401));
    await signIn();
    ask('q');
    expect(await screen.findByText('Sign in again: a key is missing.')).toBeTruthy();
  });

  it('New task starts an empty conversation with its own history', async () => {
    chatResponses.push(() => sseResponse(auditEvents()));
    chatResponses.push(() => sseResponse([{ event: 'done', data: { turn_count: 0 } }]));
    await signIn();
    ask('Audit this account');
    await screen.findByText('Estimated model cost: $0.01');
    fireEvent.click(screen.getByRole('button', { name: 'New task' }));
    ask('Second');
    await waitFor(() => expect(chatBodies).toHaveLength(2));
    expect(chatBodies[1].history).toEqual([]);
  });

  it('renders no image from model markdown, keeping the alt text', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'see ![leaky](https://evil.test/a.png?d=secret) end' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('x');
    await screen.findByText(/leaky/, { selector: '.msg *' });
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[src*="evil.test"]')).toBeNull();
  });

  it('opens links in a new tab without opener', async () => {
    chatResponses.push(() =>
      sseResponse([
        { event: 'text_delta', data: { delta: 'go to [docs](https://cloud.ibm.com/docs)' } },
        { event: 'done', data: { turn_count: 1 } },
      ]),
    );
    await signIn();
    ask('x');
    const link = await screen.findByRole('link', { name: 'docs' });
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('shows an error when the stream ends without done', async () => {
    chatResponses.push(() =>
      sseResponse([{ event: 'text_delta', data: { delta: 'partial answer' } }]),
    );
    await signIn();
    ask('x');
    expect(await screen.findByText(/The answer was cut off\. Please try again\./)).toBeTruthy();
  });

  it('does not add a cut-off error after an error event', async () => {
    chatResponses.push(() =>
      sseResponse([{ event: 'error', data: { message: 'Model failed.', recoverable: false } }]),
    );
    await signIn();
    ask('x');
    await screen.findByText('Model failed.');
    expect(screen.queryByText(/cut off/)).toBeNull();
  });

  it('marks a running tool row stopped after Stop, with no cut-off error', async () => {
    chatResponses.push(() => {
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(
            enc.encode(
              'event: tool_start\ndata: {"call_id":"c9","tool_name":"list_vpcs","tool_input":{}}\n\n',
            ),
          );
          abortHook = () => c.error(new DOMException('aborted', 'AbortError'));
        },
      });
      return new Response(stream, { status: 200 });
    });
    await signIn();
    ask('x');
    await screen.findByText('running…');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await screen.findByText('stopped');
    expect(screen.queryByText('running…')).toBeNull();
    expect(screen.queryByText(/cut off/)).toBeNull();
  });

  describe('spending limit', () => {
    const usage = (cost: number): SSEEvent[] => [
      { event: 'usage', data: { input_tokens: 0, output_tokens: 0, cost_usd: cost } },
      { event: 'done', data: { turn_count: 1 } },
    ];
    const LIMIT_5 = 'This conversation has reached its spending limit of $5. Start a new task, or raise the limit on the Settings page.';

    it('blocks the send at a cost of 5.01 with the default limit of 5', async () => {
      chatResponses.push(() => sseResponse(usage(5.01)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $5.01');
      ask('Second');
      expect(await screen.findByText(LIMIT_5)).toBeTruthy();
      expect(chatBodies).toHaveLength(1);
    });

    it('shows a fractional limit with two decimals', async () => {
      localStorage.setItem('aa.spendLimitUsd', '0.5');
      chatResponses.push(() => sseResponse(usage(0.6)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $0.60');
      ask('Second');
      expect(await screen.findByText(/spending limit of \$0\.50\./)).toBeTruthy();
    });

    it('clears the warning when a new task starts', async () => {
      chatResponses.push(() => sseResponse(usage(6)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $6.00');
      ask('Second');
      await screen.findByText(LIMIT_5);
      fireEvent.click(screen.getByRole('button', { name: /New task/ }));
      await waitFor(() => expect(screen.queryByText(LIMIT_5)).toBeNull());
    });

    it('sends at a cost of 4.99', async () => {
      chatResponses.push(() => sseResponse(usage(4.99)));
      chatResponses.push(() => sseResponse(usage(0)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $4.99');
      ask('Second');
      await waitFor(() => expect(chatBodies).toHaveLength(2));
      expect(screen.queryByText(LIMIT_5)).toBeNull();
    });

    it('uses the limit kept in storage', async () => {
      localStorage.setItem('aa.spendLimitUsd', '10');
      chatResponses.push(() => sseResponse(usage(7)));
      chatResponses.push(() => sseResponse(usage(0)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $7.00');
      ask('Second');
      await waitFor(() => expect(chatBodies).toHaveLength(2));
    });

    it('uses the default of 5 when storage throws', async () => {
      chatResponses.push(() => sseResponse(usage(6)));
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $6.00');
      vi.stubGlobal('localStorage', {
        getItem: () => {
          throw new Error('blocked');
        },
      });
      ask('Second');
      expect(await screen.findByText(LIMIT_5)).toBeTruthy();
      expect(chatBodies).toHaveLength(1);
    });

    it('never limits a Bob task, at any cost', async () => {
      chatResponses.push(() => sseResponse(usage(50)));
      chatResponses.push(() => sseResponse(usage(0)));
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url === '/api/session') return jsonResponse({ ...SESSION_BODY, models: ['bob'] });
          if (url === '/api/chat') {
            chatBodies.push(JSON.parse(init!.body as string));
            return chatResponses.shift()!();
          }
          throw new Error(`unexpected ${url}`);
        }),
      );
      await signIn();
      ask('First');
      await screen.findByText('Estimated model cost: $50.00');
      ask('Second');
      await waitFor(() => expect(chatBodies).toHaveLength(2));
    });
  });
});
