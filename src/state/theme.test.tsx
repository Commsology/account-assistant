import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readThemeChoice, resolveTheme, saveThemeChoice, ThemeProvider, useThemePreference } from './theme';

type Listener = (e: { matches: boolean }) => void;

let dark = false;
let listeners: Listener[] = [];

function stubSystem(prefersDark: boolean) {
  dark = prefersDark;
  listeners = [];
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query.includes('prefers-color-scheme: dark') ? dark : false;
    },
    media: query,
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: (_: string, l: Listener) => (listeners = listeners.filter((x) => x !== l)),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

function Probe() {
  const { choice, theme, setChoice } = useThemePreference();
  return (
    <div>
      <span data-testid="choice">{choice}</span>
      <span data-testid="theme">{theme}</span>
      <button onClick={() => setChoice('dark')}>dark</button>
      <button onClick={() => setChoice('light')}>light</button>
      <button onClick={() => setChoice('system')}>system</button>
    </div>
  );
}

function mount() {
  return render(
    <ThemeProvider>
      <Probe />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  stubSystem(false);
  document.documentElement.className = '';
  document.documentElement.style.colorScheme = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('resolveTheme', () => {
  it('uses the saved choice, else the system setting', () => {
    expect(resolveTheme('light', true)).toBe('white');
    expect(resolveTheme('dark', false)).toBe('g100');
    expect(resolveTheme('system', true)).toBe('g100');
    expect(resolveTheme('system', false)).toBe('white');
  });
});

describe('the saved choice', () => {
  it('defaults to the system setting when nothing is saved', () => {
    expect(readThemeChoice()).toBe('system');
  });

  it('round-trips light, dark and system and ignores rubbish', () => {
    saveThemeChoice('dark');
    expect(readThemeChoice()).toBe('dark');
    saveThemeChoice('light');
    expect(readThemeChoice()).toBe('light');
    localStorage.setItem('aa.theme', 'purple');
    expect(readThemeChoice()).toBe('system');
  });

  it('survives storage that throws', () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked, clear: blocked });
    expect(readThemeChoice()).toBe('system');
    expect(() => saveThemeChoice('dark')).not.toThrow();
  });
});

describe('ThemeProvider', () => {
  it('follows a dark system setting when nothing is saved', () => {
    stubSystem(true);
    mount();
    expect(screen.getByTestId('theme').textContent).toBe('g100');
    expect(document.documentElement.classList.contains('cds--g100')).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe('dark');
  });

  it('follows a light system setting when nothing is saved', () => {
    mount();
    expect(screen.getByTestId('theme').textContent).toBe('white');
    expect(document.documentElement.classList.contains('cds--white')).toBe(true);
    expect(document.documentElement.classList.contains('cds--g100')).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it('prefers the saved choice over the system setting', () => {
    stubSystem(true);
    saveThemeChoice('light');
    mount();
    expect(screen.getByTestId('theme').textContent).toBe('white');
    expect(document.documentElement.classList.contains('cds--white')).toBe(true);
  });

  it('saves a new choice and switches the root class, leaving one theme class only', () => {
    mount();
    fireEvent.click(screen.getByText('dark'));
    expect(localStorage.getItem('aa.theme')).toBe('dark');
    expect(document.documentElement.classList.contains('cds--g100')).toBe(true);
    expect(document.documentElement.classList.contains('cds--white')).toBe(false);
  });

  it('keeps other classes on the root', () => {
    document.documentElement.className = 'keep';
    mount();
    expect(document.documentElement.classList.contains('keep')).toBe(true);
  });

  it('follows a change of system setting while the choice is system, and not otherwise', () => {
    mount();
    act(() => {
      dark = true;
      listeners.forEach((l) => l({ matches: true }));
    });
    expect(screen.getByTestId('theme').textContent).toBe('g100');
    fireEvent.click(screen.getByText('light'));
    act(() => {
      dark = false;
      listeners.forEach((l) => l({ matches: false }));
      dark = true;
      listeners.forEach((l) => l({ matches: true }));
    });
    expect(screen.getByTestId('theme').textContent).toBe('white');
  });
});
