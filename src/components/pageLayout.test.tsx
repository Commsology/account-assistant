import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { resolve } from 'node:path';
import * as sass from 'sass';
import RecordsPage from './RecordsPage';
import CostPage from './CostPage';
import SettingsPage from './SettingsPage';
import HelpPage from './HelpPage';
import DocumentView from './DocumentView';
import DeploymentsPage from '../pages/DeploymentsPage';
import { ThemeProvider } from '../state/theme';

vi.mock('../api/client', async (orig) => ({
  ...(await orig<typeof import('../api/client')>()),
  getDocument: vi.fn(async () => '<p>doc</p>'),
  getComments: vi.fn(async () => ({ sections: [], comments: [], state: 'validated' })),
}));

const reply = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ records: [], approvals: [], months: [], questions: [], deployments: [] })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pages: [string, string, () => React.ReactElement][] = [
  ['Records', 'Records', () => <RecordsPage />],
  ['Approvals and cost', 'Approvals and cost', () => <CostPage />],
  ['Deployments', 'Deployments', () => <DeploymentsPage onOpenDocument={() => {}} />],
  ['Settings', 'Settings', () => <ThemeProvider><SettingsPage /></ThemeProvider>],
  ['Help', 'How to use Account Assistant', () => <HelpPage onPick={() => {}} />],
];

describe('page headers', () => {
  it.each(pages)('%s has a page header holding its one h1', async (_n, title, el) => {
    const { container } = render(el());
    const header = container.querySelector('.page-header');
    expect(header).toBeTruthy();
    expect(within(header as HTMLElement).getByRole('heading', { level: 1, name: title })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('the document page has a breadcrumb back to its parent instead of a Back button', async () => {
    const onBack = vi.fn();
    render(<DocumentView doc={{ deploymentId: 'd-1', kind: 'sdd', version: 2, title: 'Design v2' }} onBack={onBack} />);
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    fireEvent.click(within(nav).getByRole('link', { name: 'Deployments' }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Design v2');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
  });

  it('the document breadcrumb names the page it came from', () => {
    render(<DocumentView doc={{ deploymentId: 'd-1', kind: 'sdd', version: 2, title: 'Design v2' }} parent="Conversation" onBack={() => {}} />);
    expect(within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', { name: 'Conversation' })).toBeTruthy();
  });
});

// jsdom does not lay out a page, so the phone stacking is checked in the compiled style sheet.
// The visual check at 500px is manual.
const root = resolve(__dirname, '../..');
const css = sass.compile(resolve(root, 'src/styles.scss'), { loadPaths: [resolve(root, 'node_modules')], quietDeps: true, silenceDeprecations: ['import', 'global-builtin', 'mixed-decls'] }).css;
const phone = [...css.matchAll(/@media \(max-width: 41\.98rem\)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)].map((m) => m[1]).join('\n');

describe('phone stacking (below 672px)', () => {
  const body = (sel: string) => phone.match(new RegExp(`${sel.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  it('puts the chat input above the Send button', () => {
    expect(body('.conversation__input')).toContain('flex-direction: column');
    expect(body('.conversation__input')).toContain('align-items: stretch');
  });
  it('stacks the label above the value on the approval card', () => {
    expect(body('.approval__fields')).toContain('grid-template-columns: 1fr');
  });
  it('lets the document comments sit under the document without their own scroll area', () => {
    expect(body('.document__comments')).toContain('max-height: none');
  });
  it('adds no hex colours', () => {
    const own = css.slice(css.indexOf('.page-header')).replace(/var\([^)]*\)/g, '');
    expect(own.match(/#[0-9a-f]{3,6}\b/gi)?.filter((h) => h.toLowerCase() !== '#fff') ?? []).toEqual([]);
  });
});

describe('left edge', () => {
  const rule = (sel: string) => css.match(new RegExp(`${sel.replace(/[.\\\-]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  it('puts the heading, tables, tabs and toolbars on the page padding edge', () => {
    expect(rule('.page-header .cds--css-grid')).toContain('padding-inline: 0');
    expect(rule('.page-header .cds--css-grid-column')).toContain('margin-inline: 0');
    expect(rule('.page__grid .cds--css-grid')).toContain('padding-inline: 0');
    expect(rule('.page__grid .cds--css-grid-column')).toContain('margin-inline: 0');
  });
});
