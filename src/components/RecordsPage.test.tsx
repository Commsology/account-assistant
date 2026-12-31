import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import RecordsPage from './RecordsPage';

const reply = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } });
const records = [
  { time: '2026-10-30T12:00:02.000Z', iam_id: 'IBMid-1', type: 'apply', model: 'bob', detail: { proposal_id: 'p-1', kind: 'delete_volume', ok: true } },
  { time: '2026-10-30T12:00:01.000Z', iam_id: 'IBMid-1', type: 'proposal', model: 'claude', detail: { summary: 'Delete volume old-data (r010-x) in eu-de' } },
];

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => reply({ records })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Records page table', () => {
  it('says records stay on this computer until they are deleted, with no 90-day limit', async () => {
    render(<RecordsPage />);
    await screen.findByText('apply');
    expect(screen.getByText(/kept on this computer until you delete it/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/90 days/);
  });

  it('is one Carbon table with the same four columns', async () => {
    render(<RecordsPage />);
    await screen.findByText('Delete volume old-data (r010-x) in eu-de');
    const table = screen.getByRole('table', { name: 'Record list' });
    for (const h of ['Time', 'Type', 'Model', 'What']) expect(within(table).getByRole('columnheader', { name: new RegExp(h) })).toBeTruthy();
    expect(table.classList.contains('cds--data-table')).toBe(true);
  });

  it('shows type and model as tags and keeps their words', async () => {
    const { container } = render(<RecordsPage />);
    await screen.findByText('apply');
    expect(container.querySelectorAll('.cds--tag').length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText('claude')).toBeTruthy();
  });

  it('sorts by time and filters with a labelled search box', async () => {
    render(<RecordsPage />);
    await screen.findByText('apply');
    const header = screen.getByRole('columnheader', { name: /Time/ });
    fireEvent.click(within(header).getByRole('button'));
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search records' }), { target: { value: 'volume old' } });
    expect(screen.queryByText('apply')).toBeNull();
    expect(screen.getByText('proposal')).toBeTruthy();
  });

  it('shows a loading state before the records arrive', () => {
    const { container } = render(<RecordsPage />);
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
  });

  it('still says plainly when there is nothing recorded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ records: [] })));
    render(<RecordsPage />);
    expect(await screen.findByText('Nothing recorded yet.')).toBeTruthy();
  });
});
