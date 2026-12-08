import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../App';
import { SESSION_BODY, jsonResponse } from '../__tests__/helpers';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/session') return jsonResponse(SESSION_BODY);
      return jsonResponse({ deployments: [], approvals: [], months: [], questions: [], records: [], rows: [], bob_cap_bobcoins: 0 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function signedIn() {
  render(<App />);
  await screen.findByText('Test Account');
}

describe('the shell', () => {
  it('titles the side navigation above its first link', async () => {
    await signedIn();
    const nav = screen.getByRole('navigation', { name: 'Side navigation' });
    const title = within(nav).getByText('Account Assistant');
    const first = within(nav).getAllByRole('button')[0];
    expect(title.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('has a skip link that is first in the tab order and points at the main content', async () => {
    await signedIn();
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip.getAttribute('href')).toBe('#main-content');
    const tabbable = Array.from(document.body.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')).filter((e) => e.tabIndex >= 0);
    expect(tabbable[0]).toBe(skip);
    expect(document.getElementById('main-content')).toBe(screen.getByRole('main'));
  });

  it('has one main landmark holding the page', async () => {
    await signedIn();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(within(screen.getByRole('main')).getByLabelText('Ask about this account')).toBeTruthy();
  });

  it('keeps the navigation as a landmark with every destination and the tasks', async () => {
    await signedIn();
    const nav = screen.getByRole('navigation', { name: 'Side navigation' });
    for (const name of ['New task', 'Settings', 'Deployments', 'Records', 'Approvals and cost', 'Help']) {
      expect(within(nav).getAllByRole('button', { name }).length).toBeGreaterThan(0);
    }
    expect(nav.className).toContain('cds--side-nav');
  });

  it('marks the page on screen as current in the navigation', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    expect(screen.getByRole('button', { name: 'Records' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Settings' }).getAttribute('aria-current')).toBeNull();
  });

  it.each([
    ['Chat', null],
    ['Settings', 'Settings'],
    ['Records', 'Records'],
    ['Deployments', 'Deployments'],
    ['Approvals and cost', 'Approvals and cost'],
    ['Help', 'Help'],
  ])('has exactly one h1 on the %s page', async (_label, button) => {
    await signedIn();
    if (button) fireEvent.click(screen.getByRole('button', { name: button }));
    const h1 = await screen.findAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
  });

  it('names the page in the document title', async () => {
    await signedIn();
    expect(document.title).toBe('Conversation - Account Assistant');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(document.title).toBe('Settings - Account Assistant');
  });

  it('opens and closes the navigation with the menu button', async () => {
    await signedIn();
    const toggle = screen.getByRole('button', { name: 'Open menu' });
    const nav = screen.getByRole('navigation', { name: 'Side navigation' });
    expect(nav.className).not.toContain('cds--side-nav--expanded');
    fireEvent.click(toggle);
    expect(nav.className).toContain('cds--side-nav--expanded');
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(nav.className).not.toContain('cds--side-nav--expanded');
  });
});

describe('themes', () => {
  const root = document.documentElement;
  beforeEach(() => {
    root.className = '';
  });

  it('starts light when the system is light and nothing is saved', async () => {
    await signedIn();
    expect(root.classList.contains('cds--white')).toBe(true);
    expect(screen.getByRole('button', { name: 'Switch to dark theme' })).toBeTruthy();
  });

  it('starts from the saved choice', async () => {
    localStorage.setItem('aa.theme', 'dark');
    await signedIn();
    expect(root.classList.contains('cds--g100')).toBe(true);
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeTruthy();
  });

  it('switches with the header toggle and saves the choice', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(root.classList.contains('cds--g100')).toBe(true);
    expect(root.classList.contains('cds--white')).toBe(false);
    expect(localStorage.getItem('aa.theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(root.classList.contains('cds--white')).toBe(true);
    expect(localStorage.getItem('aa.theme')).toBe('light');
  });

  it('applies the theme before sign-in too', async () => {
    localStorage.setItem('aa.theme', 'dark');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'no' }, 401)));
    render(<App />);
    expect(root.classList.contains('cds--g100')).toBe(true);
  });

  it('offers Light, Dark and Use system setting on the Settings page and applies the pick', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect((screen.getByLabelText('Use system setting') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText('Light')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dark'));
    expect(root.classList.contains('cds--g100')).toBe(true);
    expect(localStorage.getItem('aa.theme')).toBe('dark');
    fireEvent.click(screen.getByLabelText('Use system setting'));
    expect(localStorage.getItem('aa.theme')).toBe('system');
    expect(root.classList.contains('cds--white')).toBe(true);
  });

  it('keeps the Settings pick and the toggle in step', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect((screen.getByLabelText('Dark') as HTMLInputElement).checked).toBe(true);
  });

  it('shows a toast when the spending limit is saved, and none for an amount that is not saved', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const input = screen.getByLabelText('Spending limit (US dollars per conversation)');
    fireEvent.change(input, { target: { value: '0' } });
    expect(screen.queryByText('Spending limit saved')).toBeNull();
    fireEvent.change(input, { target: { value: '7' } });
    const toast = screen.getByText('Spending limit saved').closest('[role="status"]');
    expect(toast).toBeTruthy();
    fireEvent.change(input, { target: { value: '8' } });
    expect(screen.getAllByText('Spending limit saved')).toHaveLength(1);
  });
});

describe('the header panels', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/session') return jsonResponse({ ...SESSION_BODY, models: ['claude', 'openrouter'], read_identity: { key: 'K', iam_id: 'i', name: 'aa-reader', service_id: true } });
        return jsonResponse({});
      }),
    );
  });

  const panelOf = (label: string) => screen.getByLabelText(label, { selector: '.cds--header-panel' });

  it('opens the model panel from a header action and closes it again', async () => {
    await signedIn();
    const action = screen.getByRole('button', { name: 'Choose model' });
    expect(action.getAttribute('aria-expanded')).toBe('false');
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
    fireEvent.click(action);
    expect(action.getAttribute('aria-expanded')).toBe('true');
    expect(panelOf('Model').className).toContain('cds--header-panel--expanded');
    fireEvent.click(action);
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
  });

  it('keeps the model choices in the panel and not in the header bar', async () => {
    await signedIn();
    const bar = document.querySelector('.cds--header__global')!;
    expect(within(panelOf('Model')).getByRole('button', { name: 'Use OpenRouter' })).toBeTruthy();
    expect(within(panelOf('Model')).getByRole('button', { name: 'Use Opus 5.5' })).toBeTruthy();
    expect(within(bar as HTMLElement).queryByRole('button', { name: /^Use / })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Use OpenRouter$/ })).toHaveLength(1);
  });

  it('shows the model answering in the panel and closes the panel after a pick', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    expect(within(panelOf('Model')).getByText('Sonnet 5.5')).toBeTruthy();
    fireEvent.click(within(panelOf('Model')).getByRole('button', { name: 'Use Opus 5.5' }));
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    expect(within(panelOf('Model')).getByText('Opus 5.5')).toBeTruthy();
  });

  it('closes the panel on Escape and on a click outside it', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    fireEvent.keyDown(panelOf('Model'), { key: 'Escape' });
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    fireEvent.click(screen.getByRole('main'));
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
  });

  it('shows the signed-in account in a header action that opens an account panel', async () => {
    await signedIn();
    const action = screen.getByRole('button', { name: 'Account: Test Account' });
    expect(action.className).toContain('cds--header__action');
    fireEvent.click(action);
    expect(panelOf('Account').className).toContain('cds--header-panel--expanded');
    expect(within(panelOf('Account')).getByText('Test Account')).toBeTruthy();
    expect(within(panelOf('Account')).getByText('Commands run as aa-reader (read-only)')).toBeTruthy();
  });

  it('has one panel open at a time', async () => {
    await signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Account: Test Account' }));
    expect(panelOf('Model').className).not.toContain('cds--header-panel--expanded');
    expect(panelOf('Account').className).toContain('cds--header-panel--expanded');
  });
});
