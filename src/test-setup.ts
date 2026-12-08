import { beforeEach } from 'vitest';
import { SESSION_BODY, SESSION_TOKEN } from './__tests__/helpers';
// jsdom has no ResizeObserver; Carbon's TextArea uses one.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub;

// jsdom has no matchMedia; Carbon's SideNav asks it whether the window is wide. Tests run as a narrow window.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

// Node's own localStorage global can shadow jsdom's and be missing; tests get a plain in-memory one.
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, v: string) => void memory.set(k, String(v)),
    removeItem: (k: string) => void memory.delete(k),
    clear: () => memory.clear(),
  },
});

// Same for sessionStorage, which holds the session token the app hands the page. Tests start with it claimed.
const tab = new Map<string, string>();
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (k: string) => tab.get(k) ?? null,
    setItem: (k: string, v: string) => void tab.set(k, String(v)),
    removeItem: (k: string) => void tab.delete(k),
    clear: () => tab.clear(),
  },
});

// Tests other than the help tests start as a person who has already seen the first-run help (the id in the shared test session).
beforeEach(() => {
  memory.clear();
  tab.clear();
  tab.set('aa.session', SESSION_TOKEN);
  memory.set('aa.helpSeen', SESSION_BODY.identity.iamId);
});
