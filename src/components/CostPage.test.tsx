import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import CostPage from './CostPage';

const reply = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
const approvals = [
  { card_id: 'c1', conversation_id: 'x', model: 'claude', model_version: '5.5', who: 'IBMid-1', time: '2026-10-30T12:00:00.000Z', decision: 'approve', lines: ['ibmcloud is volume-delete r010-x'], place: { account: { name: 'Prod' }, region: 'eu-de' }, preview: 'Delete volume', result: 'succeeded', readback: 'shown' },
  { card_id: 'c2', conversation_id: 'x', model: 'bob', model_version: 'unknown', who: 'IBMid-1', time: '2026-10-29T12:00:00.000Z', decision: 'decline', lines: ['a', 'b'], place: null, preview: null, result: 'declined', readback: 'none' },
  { card_id: 'c3', conversation_id: 'x', model: 'claude', model_version: 'unknown', who: 'IBMid-1', time: '2026-10-28T12:00:00.000Z', decision: 'approve', lines: ['c'], place: null, preview: null, result: 'failed', readback: 'not_verified' },
];
const costs = {
  bob_cap_bobcoins: 5,
  months: [
    { month: '2026-10', model: 'claude', questions: 3, cost_usd: 1.5, cap_hits: 0 },
    { month: '2026-10', model: 'bob', questions: 2, bobcoins: 0.25, cap_hits: 1 },
  ],
  questions: [
    { time: '2026-10-30T12:00:00.000Z', conversation_id: 'x', model: 'claude', model_version: '5.5', cost_usd: 0.5, cap_hit: false },
    { time: '2026-10-29T12:00:00.000Z', conversation_id: 'x', model: 'bob', model_version: 'unknown', bobcoins: 0.125, cap_hit: true },
  ],
};

function stub(a: unknown = approvals, c: unknown = costs) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => reply(String(url).includes('approvals') ? { approvals: a } : c)));
}
beforeEach(() => stub());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Approvals and cost page', () => {
  it('says records stay on this computer until they are deleted, with no 90-day limit', async () => {
    render(<CostPage />);
    await screen.findAllByRole('tab');
    expect(screen.getByText(/Records are kept on this computer until you delete them/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/90 days/);
  });

  it('has three tabs, with cost per month first', async () => {
    render(<CostPage />);
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Cost per month', 'Cost per question', 'Approvals']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('table', { name: 'Cost per month' }).classList.contains('cds--data-table')).toBe(true);
  });

  it('shows dollars and Bobcoins separately, never converted', async () => {
    render(<CostPage />);
    const table = await screen.findByRole('table', { name: 'Cost per month' });
    expect(within(table).getByText('$1.50')).toBeTruthy();
    expect(within(table).getByText('0.250 Bobcoins')).toBeTruthy();
    expect(screen.getByText(/Bob is counted in Bobcoins and is not turned into dollars. Bob stops a question at 5 Bobcoins/)).toBeTruthy();
    expect(table.textContent).not.toMatch(/\$0\.25/);
  });

  it('shows cost per question with the cap as a tag with words', async () => {
    render(<CostPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cost per question' }));
    const table = await screen.findByRole('table', { name: 'Cost per question' });
    expect(within(table).getByText('Claude 5.5')).toBeTruthy();
    expect(within(table).getByText('0.125 Bobcoins')).toBeTruthy();
    expect(within(table).getByText('Yes').closest('.cds--tag')).toBeTruthy();
    expect(within(table).getByText('No').closest('.cds--tag')).toBeTruthy();
  });

  it('shows approvals with result and read back as tags', async () => {
    render(<CostPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Approvals' }));
    const table = await screen.findByRole('table', { name: 'Approvals' });
    for (const h of ['When', 'Who', 'What ran', 'Where', 'Preview', 'Result', 'Read back', 'Model']) expect(within(table).getByRole('columnheader', { name: new RegExp(h) })).toBeTruthy();
    expect(within(table).getByText('ibmcloud is volume-delete r010-x')).toBeTruthy();
    expect(within(table).getByText('Prod, eu-de')).toBeTruthy();
    for (const w of ['Done', 'Declined', 'Failed', 'Shown by a fresh read', 'No read-back', 'Not verified']) {
      expect(within(table).getByText(w).closest('.cds--tag')).toBeTruthy();
    }
  });

  it('says so in plain words when a list is empty', async () => {
    stub([], { bob_cap_bobcoins: 5, months: [], questions: [] });
    render(<CostPage />);
    expect((await screen.findAllByText('No questions recorded yet.')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Approvals' }));
    expect(await screen.findByText('No approvals recorded yet.')).toBeTruthy();
  });

  it('shows the error and no tables when loading fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500, headers: { 'Content-Type': 'application/json' } })));
    render(<CostPage />);
    expect(await screen.findByText(/boom|Could not load/)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
