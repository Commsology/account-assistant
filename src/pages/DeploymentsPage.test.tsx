import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import DeploymentsPage from './DeploymentsPage';


const row = { id: 'd-1', name: 'My app', state: 'deploying', created: '2026-11-01T10:00:00Z', entry_id: 'e', region: 'eu-de' };
let state: string;
let detailCalls: number;
let asBuiltCount: number;
let comments: unknown[];
let regen: () => Response | Promise<Response>;
let asBuiltRaw: unknown;
let regenCalls: number;
let extra: Record<string, unknown>;
let discount: Record<string, unknown>;
const reply = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  detailCalls = 0;
  asBuiltCount = 1;
  asBuiltRaw = undefined;
  regenCalls = 0;
  extra = {};
  discount = {};
  comments = [];
  regen = () => { asBuiltCount = 2; return reply({ version: 2, changes: 1 }); };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/deployments/d-1/as-built/regenerate' && init?.method === 'POST') { regenCalls++; return regen(); }
    if (url === '/api/deployments') return reply({ deployments: [{ ...row, state }] });
    if (url === '/api/discount/d-1') return reply(discount);
    detailCalls++;
    return reply({ ...row, ...extra, state, error: state === 'deploy_failed' ? 'quota' : undefined, sdd: [{ version: 1 }, { version: 2 }], comments, as_built: asBuiltRaw !== undefined ? asBuiltRaw : state === 'deployed' || state === 'deploy_failed' ? Array.from({ length: asBuiltCount }, () => ({})) : undefined });
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function open() {
  const onOpen = vi.fn();
  render(<DeploymentsPage onOpenDocument={onOpen} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  fireEvent.click(screen.getByRole('link', { name: 'My app' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return onOpen;
}

describe('DeploymentsPage table', () => {
  it('shows the list in a Carbon table with the state as a tag with words', async () => {
    state = 'deploy_failed';
    render(<DeploymentsPage onOpenDocument={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const table = screen.getByRole('table');
    expect(table.className).toContain('cds--data-table');
    const tag = table.querySelector('.cds--tag');
    expect(tag?.textContent).toBe('Deploy failed');
    expect(screen.getByRole('columnheader', { name: /Region/ })).toBeTruthy();
  });
  it('filters by search text', async () => {
    state = 'deployed';
    render(<DeploymentsPage onOpenDocument={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
    expect(screen.getByText('Nothing matches "zzz".')).toBeTruthy();
  });
  it('says in plain words when there are no deployments', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ deployments: [] })));
    render(<DeploymentsPage onOpenDocument={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('No deployments yet. Ask the assistant to deploy something and it will appear here.')).toBeTruthy();
  });
  it('announces a state change in a polite live region', async () => {
    state = 'deploying';
    await open();
    const live = screen.getByRole('status', { name: 'Deployment state changes' });
    expect(live.textContent).toBe('');
    state = 'deployed';
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(live.textContent).toBe('My app is now deployed.');
  });
});

describe('DeploymentsPage document buttons', () => {
  it('sit together in a Carbon button set', async () => {
    state = 'deployed';
    await open();
    const set = screen.getByRole('button', { name: /Open design \(version 1\)/ }).closest('.cds--btn-set');
    expect(set).toBeTruthy();
    expect(set!.contains(screen.getByRole('button', { name: 'Regenerate as-built document' }))).toBe(true);
  });
});

describe('DeploymentsPage empty state', () => {
  it('shows the empty message when the service sends no list at all', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({})));
    render(<DeploymentsPage onOpenDocument={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(/No deployments yet\./).closest('.cds--tile')).toBeTruthy();
  });
});

describe('DeploymentsPage', () => {
  it.each(['validating', 'deploying', 'removing'])('polls every 15 seconds while %s', async (s) => {
    state = s;
    await open();
    expect(detailCalls).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(detailCalls).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(detailCalls).toBe(3);
  });
  it.each(['validated', 'validation_failed', 'deployed', 'deploy_failed', 'removed', 'remove_failed'])('does not poll while %s', async (s) => {
    state = s;
    await open();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(detailCalls).toBe(1);
  });
  it('stops polling once the state settles', async () => {
    state = 'deploying';
    await open();
    state = 'deployed';
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(detailCalls).toBe(2);
  });
  it('keeps polling after one failed read while the state was moving', async () => {
    state = 'deploying';
    await open();
    let fail = true;
    const ok = (globalThis.fetch as unknown as (u: string) => Promise<Response>);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (fail) { fail = false; detailCalls++; return new Response(JSON.stringify({ error: 'down' }), { status: 503 }); }
      return ok(url);
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(detailCalls).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(detailCalls).toBe(3);
  });
  it('does not poll after a failed read of a settled deployment', async () => {
    state = 'deployed';
    await open();
    vi.stubGlobal('fetch', vi.fn(async () => { detailCalls++; return new Response('{}', { status: 503 }); }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(detailCalls).toBe(1);
  });
  it('shows the error and opens each design and the as-built document', async () => {
    state = 'deploy_failed';
    const onOpen = await open();
    expect(screen.getByText('quota')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open design (version 2)' }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ deploymentId: 'd-1', kind: 'sdd', version: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Open as-built document (version 1)' }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ deploymentId: 'd-1', kind: 'as-built' }));
  });
  it('Regenerate is visible for deployed and hidden for validated, deploying and removed', async () => {
    for (const s of ['deployed', 'validated', 'deploying', 'removed']) {
      cleanup();
      state = s;
      await open();
      expect(!!screen.queryByRole('button', { name: 'Regenerate as-built document' })).toBe(s === 'deployed');
    }
  });
  it('clicking it calls the endpoint, then shows version 2 buttons', async () => {
    state = 'deployed';
    await open();
    expect(screen.queryByRole('button', { name: 'Open as-built document (version 2)' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate as-built document' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: 'Open as-built document (version 2)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open as-built document (version 1)' })).toBeTruthy();
  });
  it('a reused version says so', async () => {
    state = 'deployed';
    regen = () => reply({ version: 1, changes: 0, reused: true });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate as-built document' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('Version 1 was made less than a minute ago; showing it.')).toBeTruthy();
  });
  it('a 502 shows the message', async () => {
    state = 'deployed';
    regen = () => new Response(JSON.stringify({ error: 'IBM Cloud could not be read.' }), { status: 502 });
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate as-built document' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('IBM Cloud could not be read.')).toBeTruthy();
  });
  it('one button per as-built version', async () => {
    state = 'deployed';
    asBuiltCount = 3;
    const onOpen = await open();
    for (const n of [1, 2, 3]) expect(screen.getByRole('button', { name: `Open as-built document (version ${n})` })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open as-built document (version 3)' }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'as-built', version: 3 }));
  });
  it('the design button shows the open comment count for that version', async () => {
    state = 'deployed';
    comments = [
      { id: 'c-1', sdd_version: 2, section: 'a', text: 't', time: 't', status: 'open' },
      { id: 'c-2', sdd_version: 2, section: 'a', text: 't', time: 't', status: 'open' },
      { id: 'c-3', sdd_version: 1, section: 'a', text: 't', time: 't', status: 'answered', answered: { version: 2, reply: 'r', time: 't' } },
    ];
    await open();
    expect(screen.getByRole('button', { name: 'Open design (version 2) (2 open comments)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open design (version 1)' })).toBeTruthy();
  });
  it('closed comment is not counted as open', async () => {
    state = 'deployed';
    comments = [
      { id: 'c-1', sdd_version: 2, section: 'a', text: 't', time: 't', status: 'open' },
      { id: 'c-2', sdd_version: 2, section: 'a', text: 't', time: 't', status: 'closed', closed: { time: 't', reason: 'Closed: approved before an answer' } },
    ];
    await open();
    expect(screen.getByRole('button', { name: 'Open design (version 2) (1 open comment)' })).toBeTruthy();
  });
  it('Regenerate called twice quickly calls the endpoint once', async () => {
    state = 'deployed';
    regen = () => new Promise<Response>(() => {});
    await open();
    const b = screen.getByRole('button', { name: 'Regenerate as-built document' });
    fireEvent.click(b);
    fireEvent.click(b);
    expect(regenCalls).toBe(1);
  });
  it('a failed refresh after a successful regenerate says the version was added', async () => {
    state = 'deployed';
    await open();
    const ok = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url === '/api/deployments/d-1' ? new Response('{}', { status: 503 }) : ok(url, init))));
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate as-built document' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('Version 2 was added, but the page could not be refreshed.')).toBeTruthy();
  });
  it('a regenerate that finishes after another deployment was chosen does not replace its page', async () => {
    state = 'deployed';
    let release: (r: Response) => void = () => {};
    regen = () => new Promise<Response>((r) => { release = r; });
    const ok = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/deployments') return reply({ deployments: [{ ...row, state }, { ...row, id: 'd-2', name: 'Other', state }] });
      if (url === '/api/deployments/d-2') return reply({ ...row, id: 'd-2', name: 'Other', state, sdd: [], comments: [], as_built: [{}] });
      return ok(url, init);
    }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate as-built document' }));
    fireEvent.click(screen.getByRole('link', { name: 'Other' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button', { name: 'Regenerate as-built document' }).hasAttribute('disabled')).toBe(false);
    await act(async () => { release(reply({ version: 2, changes: 1 })); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('heading', { name: 'Other' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'My app' })).toBeNull();
  });
  it('an old as_built stored as one object counts as one version; a missing one as none', async () => {
    state = 'deployed';
    asBuiltRaw = { account: 'x' };
    await open();
    expect(screen.getByRole('button', { name: 'Open as-built document (version 1)' })).toBeTruthy();
    cleanup();
    state = 'deploying';
    asBuiltRaw = undefined;
    await open();
    expect(screen.queryByRole('button', { name: /Open as-built document/ })).toBeNull();
  });
  describe('a ROVS cluster deployment', () => {
    const cluster = { flavor: 'mx3d.metal.16x128', workers_per_zone: 3, zones: [{ zone: 'eu-de-1' }, { zone: 'eu-de-2' }] };
    it('shows the hourly price, the zones and the server type', async () => {
      state = 'deploying';
      extra = { engine: 'cluster', cluster, cluster_preview: { creates: [], checked_at: 't', price: { per_hour: 40.6, per_month: 29638, currency: 'USD' } } };
      await open();
      expect(screen.getByText(/40\.6 USD an hour \(about 29638 USD a month\) at list price\. Your account may have a discount\./)).toBeTruthy();
      expect(screen.getByText(/eu-de-1, eu-de-2/)).toBeTruthy();
      expect(screen.getByText(/mx3d\.metal\.16x128/)).toBeTruthy();
    });
    it("shows the account's expected bill under the price when the app knows the discount", async () => {
      state = 'validated';
      discount = { text: "Expected bill (an estimate): this account's recent discount is about 51% on Kubernetes Service (49% overall, in November 2026), so expect roughly 14,519 USD a month instead of the 29,630.7 USD list price." };
      extra = { engine: 'cluster', cluster, cluster_preview: { creates: [], checked_at: 't', price: { per_hour: 40.59, per_month: 29630.7, currency: 'USD' } } };
      await open();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(/about 51% on Kubernetes Service/)).toBeTruthy();
    });
    it('says the price could not be read when there is none', async () => {
      state = 'validated';
      extra = { engine: 'cluster', cluster, cluster_preview: { creates: [], checked_at: 't', price_note: "The price could not be read from IBM's price list." } };
      await open();
      expect(screen.getByText("The price could not be read from IBM's price list.")).toBeTruthy();
    });
    it('still shows the note', async () => {
      state = 'deploying';
      extra = { engine: 'cluster', cluster, note: 'Taking longer than usual; bare metal may be short in this zone.' };
      await open();
      expect(screen.getByText('Taking longer than usual; bare metal may be short in this zone.')).toBeTruthy();
    });
    it('shows no cluster lines for a catalog deployment', async () => {
      state = 'deploying';
      await open();
      expect(screen.queryByText(/an hour/)).toBeNull();
    });
  });
  it('keeps the state in the detail in a polite live region', async () => {
    state = 'deploying';
    await open();
    expect(screen.getByText('State:').closest('p')?.getAttribute('aria-live')).toBe('polite');
  });
});
