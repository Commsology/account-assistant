import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { SESSION_BODY, jsonResponse } from '../__tests__/helpers';
import { EXAMPLE_QUESTIONS } from './examples';

let chatCalls: number;

beforeEach(() => {
  chatCalls = 0;
  localStorage.removeItem('aa.helpSeen');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/session') return jsonResponse(SESSION_BODY);
      if (url === '/api/chat') chatCalls += 1;
      throw new Error(`unexpected ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function signIn() {
  await screen.findByText('Test Account');
}

const HELP_TITLE = 'How to use Account Assistant';

describe('first-run help', () => {
  it('has six example questions', () => {
    expect(EXAMPLE_QUESTIONS).toHaveLength(6);
  });

  it('shows on the first visit and not on the second', async () => {
    const first = render(<App />);
    await signIn();
    expect(screen.getByRole('heading', { name: HELP_TITLE })).toBeTruthy();
    first.unmount();
    render(<App />);
    await signIn();
    expect(screen.queryByRole('heading', { name: HELP_TITLE })).toBeNull();
    expect(screen.getByLabelText('Ask about this account')).toBeTruthy();
  });

  it('records which person has seen it', async () => {
    render(<App />);
    await signIn();
    expect(localStorage.getItem('aa.helpSeen')).toBe('IBMid-1');
  });

  it('shows again for a different person on the same browser', async () => {
    localStorage.setItem('aa.helpSeen', 'IBMid-someone-else');
    render(<App />);
    await signIn();
    expect(screen.getByRole('heading', { name: HELP_TITLE })).toBeTruthy();
  });

  it('is shown by the Help button', async () => {
    localStorage.setItem('aa.helpSeen', 'IBMid-1');
    render(<App />);
    await signIn();
    expect(screen.queryByRole('heading', { name: HELP_TITLE })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Help' }));
    expect(screen.getByRole('heading', { name: HELP_TITLE })).toBeTruthy();
  });

  it('covers the five points in order', async () => {
    render(<App />);
    await signIn();
    const heads = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(heads).toEqual([
      'What it can do',
      'Questions to try',
      'The models',
      'Approvals',
      'Your own IBM rights',
    ]);
  });

  it('shows the sections as a Carbon accordion, each title an h2', async () => {
    render(<App />);
    await signIn();
    const items = document.querySelectorAll('.cds--accordion__item');
    expect(items).toHaveLength(5);
    for (const h of screen.getAllByRole('heading', { level: 2 })) expect(h.closest('.cds--accordion__item')).toBeTruthy();
  });

  it('puts an example in the input and sends nothing', async () => {
    render(<App />);
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: EXAMPLE_QUESTIONS[0] }));
    const input = screen.getByLabelText('Ask about this account') as HTMLTextAreaElement;
    expect(input.value).toBe(EXAMPLE_QUESTIONS[0]);
    expect(chatCalls).toBe(0);
  });

  it('still shows when storage throws', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked, clear: blocked });
    render(<App />);
    await signIn();
    expect(screen.getByRole('heading', { name: HELP_TITLE })).toBeTruthy();
  });
});

describe('example questions', () => {
  it('are not put in the input again after leaving the conversation and coming back', async () => {
    render(<App />);
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: EXAMPLE_QUESTIONS[0] }));
    const input = () => screen.getByLabelText('Ask about this account') as HTMLTextAreaElement;
    expect(input().value).toBe(EXAMPLE_QUESTIONS[0]);
    fireEvent.change(input(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    // Back to the same task through the task list, which remounts the conversation.
    fireEvent.click(screen.getAllByRole('button', { name: 'New task' }).at(-1)!);
    expect(input().value).toBe('');
  });
});

describe('empty conversation', () => {
  it('shows three example chips that fill the input and send nothing', async () => {
    localStorage.setItem('aa.helpSeen', 'IBMid-1');
    render(<App />);
    await signIn();
    const chips = EXAMPLE_QUESTIONS.slice(0, 3).map((q) => screen.getByRole('button', { name: q }));
    expect(chips).toHaveLength(3);
    expect(chips[0].closest('.cds--tile')).toBeTruthy();
    EXAMPLE_QUESTIONS.slice(3).forEach((q) => expect(screen.queryByRole('button', { name: q })).toBeNull());
    fireEvent.click(chips[1]);
    await waitFor(() =>
      expect((screen.getByLabelText('Ask about this account') as HTMLTextAreaElement).value).toBe(EXAMPLE_QUESTIONS[1]),
    );
    expect(chatCalls).toBe(0);
  });
});

describe('help copy', () => {
  it('says keys come from the laptop environment and every change needs a card', async () => {
    render(<App />);
    await signIn();
    const text = document.body.textContent ?? '';
    expect(text).toContain('.env');
    expect(text).toContain('never held in the page');
    expect(text).not.toContain('Permissions page');
  });

  it('says how to install, update and check the laptop', async () => {
    render(<App />);
    await signIn();
    const text = document.body.textContent ?? '';
    for (const w of ['aa update', 'aa doctor', 'aa --env-file', 'GitHub release']) expect(text).toContain(w);
  });
});
