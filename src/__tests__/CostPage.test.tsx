import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../App';
import type { ApprovalRow, CostSummary } from '../../server/src/changes/recordsView';
import { SESSION_BODY, jsonResponse } from './helpers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const approval = (over: Partial<ApprovalRow>): ApprovalRow => ({
  card_id: 'card-1',
  conversation_id: 'conv-1',
  model: 'claude',
  model_version: 'claude-sonnet-5-5',
  who: 'IBMid-1',
  time: '2026-12-03T10:00:04.000Z',
  decision: 'approve',
  lines: ['ibmcloud is vpc-create web'],
  place: { account: { id: 'acc-1', name: 'Lab' }, region: 'eu-de', resource_group: { id: 'rg-1', name: 'lab' } },
  preview: 'no preview available',
  result: 'succeeded',
  readback: 'shown',
  ...over,
});

const APPROVALS: ApprovalRow[] = [
  approval({ card_id: 'card-2', model: 'bob', model_version: '2.1.0', lines: ['ibmcloud is vpc-delete old'], result: 'failed', readback: 'not_verified', preview: 'VPC old, 0 subnets' }),
  approval({}),
  approval({ card_id: 'card-3', decision: 'decline', result: 'declined', readback: 'none', lines: ['ibmcloud is vpc-delete keep'] }),
];

const COSTS: CostSummary = {
  bob_cap_bobcoins: 3,
  months: [
    { month: '2026-12', model: 'claude', questions: 2, cost_usd: 1.25, cap_hits: 1 },
    { month: '2026-12', model: 'bob', questions: 2, bobcoins: 3.5, cap_hits: 1 },
  ],
  questions: [
    { time: '2026-12-03T11:00:00.000Z', conversation_id: 'conv-2', model: 'bob', model_version: '2.1.0', bobcoins: 3, cap_hit: true },
    { time: '2026-12-02T09:00:00.000Z', conversation_id: 'conv-1', model: 'claude', model_version: 'claude-sonnet-5-5', cost_usd: 0.25, cap_hit: false },
  ],
};

async function open(tab?: string) {
  render(<App />);
  await screen.findByText('Test Account');
  fireEvent.click(screen.getByRole('button', { name: 'Approvals and cost' }));
  await screen.findByRole('heading', { name: 'Approvals and cost' });
  if (tab) fireEvent.click(await screen.findByRole('tab', { name: tab }));
}

describe('the approvals and cost page', () => {
  let costs: () => Response;
  beforeEach(() => {
    costs = () => jsonResponse(COSTS);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/session') return jsonResponse(SESSION_BODY);
        if (url === '/api/records/approvals') return jsonResponse({ approvals: APPROVALS });
        if (url === '/api/records/costs') return costs();
        throw new Error(`unexpected ${url}`);
      }),
    );
  });

  it('lists each approval with who, when, what ran, where, the result and the read-back', async () => {
    await open('Approvals');
    const rows = within(await screen.findByRole('table', { name: 'Approvals' })).getAllByRole('row');
    expect(rows).toHaveLength(4);
    const bob = within(rows[1]!);
    expect(bob.getByText('ibmcloud is vpc-delete old')).toBeTruthy();
    expect(bob.getByText('VPC old, 0 subnets')).toBeTruthy();
    expect(bob.getByText('Failed')).toBeTruthy();
    expect(bob.getByText('Not verified')).toBeTruthy();
    expect(bob.getByText('Bob 2.1.0')).toBeTruthy();
    expect(bob.getByText('IBMid-1')).toBeTruthy();
    expect(bob.getByText(/eu-de/)).toBeTruthy();
    expect(within(rows[2]!).getByText('Done')).toBeTruthy();
    expect(within(rows[3]!).getByText('Declined')).toBeTruthy();
  });

  it('shows cost per month and model, with Bobcoins for Bob, the cap and the runs that hit it', async () => {
    await open();
    const rows = within(await screen.findByRole('table', { name: 'Cost per month' })).getAllByRole('row');
    expect(within(rows[1]!).getByText('Claude')).toBeTruthy();
    expect(within(rows[1]!).getByText('$1.25')).toBeTruthy();
    expect(within(rows[2]!).getByText('3.500 Bobcoins')).toBeTruthy();
    expect(within(rows[2]!).queryByText(/\$/)).toBeNull();
    expect(screen.getByText(/Bob stops a question at 3 Bobcoins/)).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: /Runs that hit the cap/ })).toBeTruthy();
  });

  it('shows cost per question, Bob in Bobcoins', async () => {
    await open('Cost per question');
    const rows = within(await screen.findByRole('table', { name: 'Cost per question' })).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(within(rows[1]!).getByText('3.000 Bobcoins')).toBeTruthy();
    expect(within(rows[1]!).getByText('Yes')).toBeTruthy();
    expect(within(rows[2]!).getByText('$0.25')).toBeTruthy();
  });

  it('says plainly when records cannot be read', async () => {
    costs = () => jsonResponse({ error: 'Records are unavailable right now.' }, 503);
    await open();
    expect(await screen.findByText('Records are unavailable right now.')).toBeTruthy();
  });
});
