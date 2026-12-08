import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from '../App';
import type { LicenceCard } from '../../server/src/bob/licenceCard';
import type { SSEEvent } from '../../server/src/model/sse-types';
import { SESSION_BODY, jsonResponse, sseResponse } from './helpers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const card: LicenceCard = {
  id: 'lic-1',
  kind: 'bob_licence',
  files: ['/opt/bob/ibm-licence/license.txt', '/opt/bob/ibm-licence/notices.txt'],
  conversation_id: 'conv',
  iam_id: 'IBMid-1',
  account_id: 'acc-1',
  exp: Date.now() + 600_000,
};

const licenceEvents: SSEEvent[] = [
  { event: 'licence_card', data: { token: 'lic.TOKEN-1', card } },
  { event: 'history_append', data: { messages: [] } },
  { event: 'done', data: { turn_count: 1 } },
];
const answerEvents: SSEEvent[] = [
  { event: 'text_delta', data: { delta: 'Two VPCs.' } },
  { event: 'history_append', data: { messages: [{ role: 'user', content: 'How many VPCs?' }, { role: 'assistant', content: 'Two VPCs.' }] } },
  { event: 'done', data: { turn_count: 1 } },
];

let chatReplies: SSEEvent[][];
let seen: { url: string; body?: any }[];
let licenceReply: () => Response;
let hold: Promise<void> | null;

beforeEach(() => {
  chatReplies = [licenceEvents, answerEvents];
  seen = [];
  licenceReply = () => jsonResponse({ ok: true, accepted: true });
  hold = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined });
      if (url === '/api/session') return jsonResponse(SESSION_BODY);
      if (url === '/api/chat') {
        const reply = chatReplies.shift() ?? licenceEvents;
        if (hold && chats().length > 1) await hold;
        return sseResponse(reply);
      }
      if (url === '/api/bob/licence') return licenceReply();
      throw new Error(`unexpected ${url}`);
    }),
  );
});

async function ask(text = 'How many VPCs?') {
  render(<App />);
  await screen.findByText('Test Account');
  fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  return screen.findByRole('region', { name: 'Bob licence' });
}

const chats = () => seen.filter((s) => s.url === '/api/chat');
const licencePosts = () => seen.filter((s) => s.url === '/api/bob/licence');

describe('LicenceCard', () => {
  it('shows the licence file paths and an Accept and a Decline button, and accepts nothing by itself', async () => {
    const region = await ask();
    for (const f of card.files) expect(within(region).getByText(f)).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Accept' })).toBeTruthy();
    expect(within(region).getByRole('button', { name: 'Decline' })).toBeTruthy();
    expect(licencePosts()).toHaveLength(0);
  });

  it('Decline sends the decline, says Bob stays unaccepted, and asks nothing again', async () => {
    licenceReply = () => jsonResponse({ ok: true, declined: true, message: "Bob's licence was not accepted, so Bob cannot answer questions." });
    const region = await ask();
    fireEvent.click(within(region).getByRole('button', { name: 'Decline' }));
    await within(region).findByText(/was not accepted, so Bob cannot answer/i);
    expect(licencePosts()[0].body).toEqual({ token: 'lic.TOKEN-1', decision: 'decline' });
    expect(chats()).toHaveLength(1);
  });

  it('Accept sends the accept, then asks the same question again once, without the token in the history', async () => {
    const region = await ask();
    fireEvent.click(within(region).getByRole('button', { name: 'Accept' }));
    await screen.findByText('Two VPCs.', { selector: '.msg p' });
    expect(licencePosts()[0].body).toEqual({ token: 'lic.TOKEN-1', decision: 'accept' });
    expect(chats()).toHaveLength(2);
    expect(chats()[1].body.message).toBe('How many VPCs?');
    expect(JSON.stringify(chats()[1].body.history)).not.toContain('lic.');
  });

  it('shows a plain error, not a second card, when the question is refused for the licence again', async () => {
    chatReplies = [licenceEvents, licenceEvents];
    const region = await ask();
    fireEvent.click(within(region).getByRole('button', { name: 'Accept' }));
    await screen.findByText(/still says its licence is not accepted/i);
    expect(screen.getAllByRole('region', { name: 'Bob licence' })).toHaveLength(1);
    expect(chats()).toHaveLength(2);
  });

  it("shows the app's reason when the accept did not take", async () => {
    licenceReply = () => jsonResponse({ ok: false, reason: 'Bob did not save the licence as accepted.' });
    const region = await ask();
    fireEvent.click(within(region).getByRole('button', { name: 'Accept' }));
    await within(region).findByText('Bob did not save the licence as accepted.');
    await waitFor(() => expect(chats()).toHaveLength(1));
  });

  it('asks the question again without adding it to the page a second time', async () => {
    const region = await ask();
    fireEvent.click(within(region).getByRole('button', { name: 'Accept' }));
    await screen.findByText('Two VPCs.', { selector: '.msg p' });
    expect([...document.querySelectorAll('.msg--user')].map((e) => e.textContent)).toEqual(['How many VPCs?']);
  });

  it('cannot be accepted while another question is still running', async () => {
    let release = () => undefined as void;
    hold = new Promise<void>((r) => (release = r));
    chatReplies = [licenceEvents, answerEvents];
    const region = await ask();
    fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: 'Another question' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect((within(region).getByRole('button', { name: 'Accept' }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(within(region).getByRole('button', { name: 'Accept' }));
    expect(licencePosts()).toHaveLength(0);
    release();
    await screen.findByText('Two VPCs.', { selector: '.msg p' });
    await waitFor(() => expect((within(region).getByRole('button', { name: 'Accept' }) as HTMLButtonElement).disabled).toBe(false));
  });
});
