import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { GlobalTheme } from '@carbon/react';

/** What the person picked. `system` follows the operating system setting. */
export type ThemeChoice = 'light' | 'dark' | 'system';
/** The Carbon theme in use: white is the light theme the IBM Cloud console uses, g100 is its dark theme. */
export type CarbonTheme = 'white' | 'g100';

// Only this one word is stored, never anything about the person. index.html reads the same key before the app loads.
const KEY = 'aa.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const THEME_CLASSES = ['cds--white', 'cds--g10', 'cds--g90', 'cds--g100'];

/** Storage can be blocked or hold rubbish. Every access is guarded, and the system setting applies when the value cannot be used. */
export function readThemeChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function saveThemeChoice(choice: ThemeChoice): void {
  try {
    localStorage.setItem(KEY, choice);
  } catch {
    // The system setting applies next time. That is acceptable.
  }
}

export function resolveTheme(choice: ThemeChoice, systemPrefersDark: boolean): CarbonTheme {
  if (choice === 'system') return systemPrefersDark ? 'g100' : 'white';
  return choice === 'dark' ? 'g100' : 'white';
}

function systemDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches;
}

type ThemeValue = { choice: ThemeChoice; theme: CarbonTheme; setChoice: (c: ThemeChoice) => void };
const ThemeChoiceContext = createContext<ThemeValue | null>(null);

export function useThemePreference(): ThemeValue {
  const v = useContext(ThemeChoiceContext);
  if (!v) throw new Error('useThemePreference needs a ThemeProvider');
  return v;
}

function applyToRoot(theme: CarbonTheme) {
  const root = document.documentElement;
  root.classList.remove(...THEME_CLASSES);
  root.classList.add(`cds--${theme}`);
  root.style.colorScheme = theme === 'g100' ? 'dark' : 'light';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(readThemeChoice);
  const [dark, setDark] = useState(systemDark);
  const theme = resolveTheme(choice, dark);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(DARK_QUERY);
    const onChange = (e: { matches: boolean }) => setDark(e.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  // Carbon sets its colours on the document root, so every component, portal and the page background pick the theme up.
  useEffect(() => applyToRoot(theme), [theme]);

  const setChoice = useCallback((c: ThemeChoice) => {
    saveThemeChoice(c);
    setChoiceState(c);
  }, []);
  const value = useMemo(() => ({ choice, theme, setChoice }), [choice, theme, setChoice]);

  return (
    <ThemeChoiceContext.Provider value={value}>
      <GlobalTheme theme={theme}>{children}</GlobalTheme>
    </ThemeChoiceContext.Provider>
  );
}
