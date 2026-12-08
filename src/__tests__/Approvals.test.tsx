import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import type { Proposal } from '../../server/src/changes/proposal';
import type { SSEEvent } from '../../server/src/model/sse-types';
import { SESSION_BODY, SESSION_TOKEN, jsonResponse, sseResponse } from './helpers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const proposal: Proposal = {
  id: 'p-1',
  model: 'claude',
  // A card of a kind the service no longer signs: the page still draws one that an older server sent.
  kind: 'delete_volume' as Proposal['kind'],
  resource_id: 'r010-x',
  resource_crn: 'crn:x',
  resource_name: 'old-data',
  region: 'eu-de',
  account_id: 'acc-1',
  iam_id: 'IBMid-1',
  params: {},
  risk: 'high',
  summary: 'Delete volume old-data (r010-x) in eu-de',
  exp: Date.now() + 600_000,
};
let cardEvents: SSEEvent[];
const defaultCardEvents = (): SSEEvent[] => [
  { event: 'text_delta', data: { delta: 'I can delete it once you approve.' } },
  { event: 'proposal', data: { token: 'TOKEN-1', proposal } },
  { event: 'history_append', data: { messages: [{ role: 'user', content: 'Delete it' }, { role: 'assistant', content: 'I can delete it once you approve.' }] } },
  { event: 'done', data: { turn_count: 1 } },
];

type Seen = { url: string; method: string; body?: any; headers: Record<string, string> };
let seen: Seen[];
let approveReply: () => Response;
let records: unknown[];
let discountReply: () => Response;

beforeEach(() => {
  cardEvents = defaultCardEvents();
  seen = [];
  approveReply = () => jsonResponse({ ok: true, started: true, deployment_id: 'd-1', summary: proposal.summary });
  records = [];
  discountReply = () => jsonResponse({});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      seen.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body as string) : undefined, headers: (init.headers ?? {}) as Record<string, string> });
      if (url === '/api/session') return jsonResponse(SESSION_BODY);
      if (url === '/api/chat') return sseResponse(cardEvents);
      if (url === '/api/approve') return approveReply();
      if (url.startsWith('/api/records')) return jsonResponse({ records });
      if (url.startsWith('/api/discount/')) return discountReply();
      throw new Error(`unexpected ${url}`);
    }),
  );
});

async function signInAndAsk(summary = proposal.summary) {
  render(<App />);
  await screen.findByText('Test Account');
  fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: 'Delete it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText(summary);
}

/** Shows a stop-server card. */
function useServerCard() {
  const stop = { ...proposal, kind: 'stop_server' as Proposal['kind'], summary: 'Stop server old-data (r010-x) in eu-de' };
  cardEvents = defaultCardEvents().map((e) => (e.event === 'proposal' ? { ...e, data: { ...e.data, proposal: stop } } : e));
  return stop.summary;
}

const approveCalls = () => seen.filter((s) => s.url === '/api/approve');

describe('approval card', () => {
  it('shows the action, the resource name and ID, the region, the account and the risk', async () => {
    await signInAndAsk(useServerCard());
    expect(screen.getByText('old-data')).toBeTruthy();
    expect(screen.getByText('r010-x')).toBeTruthy();
    expect(screen.getByText('eu-de')).toBeTruthy();
    expect(screen.getByText('acc-1')).toBeTruthy();
    expect(screen.getByText('High risk')).toBeTruthy();
    for (const name of [/^Approve/, 'Decline']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
  });

  it.each(['stop_server', 'delete_volume', 'delete_floating_ip', 'delete_vpc', 'delete_security_group', 'tag_resource'] as const)('a %s card has no "Always allow" button: there is no such decision', async (kind) => {
    cardEvents = defaultCardEvents().map((e) => (e.event === 'proposal' ? { ...e, data: { ...e.data, proposal: { ...proposal, kind: kind as Proposal['kind'] } } } : e));
    await signInAndAsk();
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull();
  });

  it('Approve sends the token with the IBM key and says it started', async () => {
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    const started = await screen.findByText('Started. Follow it on the Deployments page.');
    expect(started.closest('.cds--inline-notification--success')?.getAttribute('role')).toBe('status');
    expect(approveCalls()).toHaveLength(1);
    expect(approveCalls()[0].body).toEqual({ token: 'TOKEN-1', decision: 'approve' });
    expect(approveCalls()[0].headers['X-AA-Session']).toBe(SESSION_TOKEN);
    expect(Object.keys(approveCalls()[0].headers)).not.toContain('X-IBM-API-Key');
  });

  it('Decline sends its decision', async () => {
    approveReply = () => jsonResponse({ ok: true, declined: true, summary: proposal.summary });
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    const declined = await screen.findByText('Declined. Nothing was changed.');
    expect(declined.closest('.cds--inline-notification--info')?.getAttribute('role')).toBe('status');
    expect(approveCalls()[0].body.decision).toBe('decline');
  });

  describe('deploy cards', () => {
    const deployProposal: Proposal = {
      ...proposal, id: 'p-d', kind: 'deploy_package', resource_id: 'd-1', resource_crn: '', resource_name: 'My app',
      params: { deployment_id: 'd-1', sdd_version: 3, config_version: 2 }, summary: 'Deploy My app to eu-de: cost not reported, 12 resources to add',
    };
    const asDeploy = (p: Proposal) => {
      cardEvents = defaultCardEvents().map((e) => (e.event === 'proposal' ? { ...e, data: { ...e.data, proposal: p } } : e));
    };

    it('has no "Always allow this kind" button, for deploy or remove', async () => {
      asDeploy(deployProposal);
      await signInAndAsk(deployProposal.summary);
      expect(screen.getByRole('button', { name: /^Approve/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull();
      cleanup();
      asDeploy({ ...deployProposal, kind: 'remove_deployment', summary: 'Remove My app and everything it created' });
      await signInAndAsk('Remove My app and everything it created');
      expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Open the design/ })).toBeNull();
    });

    it("shows the account's expected bill under a deploy card when the app knows the discount, and nothing extra when not", async () => {
      discountReply = () => jsonResponse({ text: "Expected bill (an estimate): this account's recent discount is about 51% on Kubernetes Service (49% overall, in November 2026), so expect roughly 14,519 USD a month instead of the 29,630.7 USD list price." });
      asDeploy(deployProposal);
      await signInAndAsk(deployProposal.summary);
      expect(await screen.findByText(/about 51% on Kubernetes Service/)).toBeTruthy();
      expect(seen.some((s) => s.url === '/api/discount/d-1')).toBe(true);
      cleanup();
      discountReply = () => jsonResponse({});
      asDeploy(deployProposal);
      await signInAndAsk(deployProposal.summary);
      expect(screen.queryByText(/Expected bill/)).toBeNull();
    });

    it('offers the design the card was made for', async () => {
      asDeploy(deployProposal);
      await signInAndAsk(deployProposal.summary);
      expect(screen.getByRole('button', { name: 'Open the design (version 3)' })).toBeTruthy();
    });

    it('says the deployment started and where to follow it', async () => {
      asDeploy(deployProposal);
      approveReply = () => jsonResponse({ ok: true, started: true, deployment_id: 'd-1', summary: deployProposal.summary });
      await signInAndAsk(deployProposal.summary);
      fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
      await screen.findByText('Started. Follow it on the Deployments page.');
      expect(screen.queryByText(/Done and checked/)).toBeNull();
    });

    it('says so when it started but the app could not save it', async () => {
      asDeploy(deployProposal);
      approveReply = () => jsonResponse({ ok: true, started: true, unrecorded: true, deployment_id: 'd-1', summary: deployProposal.summary });
      await signInAndAsk(deployProposal.summary);
      fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
      await screen.findByText('Started, but the app could not save it. Refresh the Deployments page in a minute.');
    });

    it('shows the note when the app says something about an approved change', async () => {
      asDeploy(deployProposal);
      approveReply = () => jsonResponse({ ok: true, started: true, deployment_id: 'd-1', note: 'The resource group g was already gone, so nothing was deleted by this card.', summary: deployProposal.summary });
      await signInAndAsk(deployProposal.summary);
      fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
      await screen.findByText(/already gone, so nothing was deleted by this card/);
    });

    it('shows IBM\'s message when it is refused', async () => {
      asDeploy(deployProposal);
      approveReply = () => jsonResponse({ ok: false, reason: 'config is locked', summary: deployProposal.summary, calls: [] });
      await signInAndAsk(deployProposal.summary);
      fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
      await screen.findByText(/config is locked/);
    });
  });

  it('the buttons are disabled once one has been clicked', async () => {
    await signInAndAsk(useServerCard());
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await screen.findByText('Started. Follow it on the Deployments page.');
    for (const name of ['Approve', 'Decline']) {
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('says in plain words when the approval has expired', async () => {
    approveReply = () => jsonResponse({ error: 'The approval has expired.' }, 400);
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await screen.findByText('The approval has expired.');
    expect(screen.queryByText(/Done and checked/)).toBeNull();
  });

  it('says so when the change was refused, and that nothing changed', async () => {
    approveReply = () => jsonResponse({ ok: false, reason: 'The volume is now attached to a server.', summary: proposal.summary, calls: [] });
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await screen.findByText(/The volume is now attached to a server\./);
    expect(screen.getByText(/Nothing was changed/)).toBeTruthy();
  });

  it('shows which tags will change', async () => {
    const tagProposal: Proposal = { ...proposal, kind: 'untag_resource' as Proposal['kind'], risk: 'low', params: { tags: ['owner:neil', 'env:dev'] }, summary: 'Remove tags from old-data (crn:x)' };
    cardEvents = [
      { event: 'proposal', data: { token: 'TOKEN-2', proposal: tagProposal } },
      { event: 'done', data: { turn_count: 1 } },
    ];
    render(<App />);
    await screen.findByText('Test Account');
    fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: 'untag it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Remove tags from old-data (crn:x)');
    expect(screen.getByText('owner:neil')).toBeTruthy();
    expect(screen.getByText('env:dev')).toBeTruthy();
  });

  it('does not say "nothing was changed" when IBM Cloud did not confirm the change', async () => {
    approveReply = () => jsonResponse({ ok: false, unknown: true, reason: 'IBM Cloud did not confirm the change (status 503). It may have been made; check before asking again.', summary: proposal.summary, calls: [] });
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await screen.findByText(/It may have been made/);
    expect(screen.queryByText(/Nothing was changed/)).toBeNull();
  });

  it('tells the next question what was decided, as a note in the history', async () => {
    await signInAndAsk();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await screen.findByText('Started. Follow it on the Deployments page.');
    fireEvent.change(screen.getByLabelText('Ask about this account'), { target: { value: 'Did it work?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(seen.filter((s) => s.url === '/api/chat')).toHaveLength(2));
    const second = seen.filter((s) => s.url === '/api/chat')[1].body;
    const last = second.history[second.history.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toMatch(/^Approval result from the app: /);
    // The note carries the kind, the ID and the outcome. A name from the account is data and stays out.
    expect(last.content).toContain('delete volume r010-x: approved and started');
    expect(last.content).not.toContain('old-data');
    expect(JSON.stringify(second)).not.toContain('TOKEN-1');
  });
});

describe('Spending limit field', () => {
  it('shows the default of 5 on the Settings page and saves a change', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const field = (await screen.findByLabelText('Spending limit (US dollars per conversation)')) as HTMLInputElement;
    expect(field.value).toBe('5');
    expect(screen.queryByLabelText('Add or remove tags')).toBeNull();
    fireEvent.change(field, { target: { value: '12' } });
    expect(localStorage.getItem('aa.spendLimitUsd')).toBe('12');
    fireEvent.change(field, { target: { value: '' } });
    expect(await screen.findByText('Enter an amount greater than zero.')).toBeTruthy();
    expect(localStorage.getItem('aa.spendLimitUsd')).toBe('12');
  });
});

describe('Records page', () => {
  it('lists the caller\'s events with time, type, model and a one-line detail', async () => {
    records = [
      { time: '2026-10-30T12:00:02.000Z', iam_id: 'IBMid-1', type: 'apply', model: 'bob', detail: { proposal_id: 'p-1', kind: 'delete_volume', ok: true } },
      { time: '2026-10-30T12:00:01.000Z', iam_id: 'IBMid-1', type: 'proposal', model: 'bob', detail: { summary: 'Delete volume old-data (r010-x) in eu-de' } },
    ];
    render(<App />);
    await screen.findByText('Test Account');
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    await screen.findByText('Delete volume old-data (r010-x) in eu-de');
    expect(screen.getByText('apply')).toBeTruthy();
    expect(screen.getByText('proposal')).toBeTruthy();
    expect(screen.getAllByText('bob').length).toBeGreaterThan(0);
  });

  it('names a Bob licence decision as a licence decision, not an approval', async () => {
    records = [{ time: '2026-12-04T10:00:00.000Z', iam_id: 'IBMid-1', type: 'decision', model: 'bob', detail: { kind: 'bob_licence', licence_card_id: 'lic-1', decision: 'accept' } }];
    render(<App />);
    await screen.findByText('Test Account');
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    await screen.findByText("Bob's licence: accepted");
  });

  it('says so when there are no records yet', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    fireEvent.click(screen.getByRole('button', { name: 'Records' }));
    await screen.findByText('Nothing recorded yet.');
  });
});

describe('no permissions page', () => {
  it('the page never asks for /api/permissions and shows no approval-setting chip', async () => {
    render(<App />);
    await screen.findByText('Test Account');
    expect(screen.queryByText(/Approvals: Ask me first/)).toBeNull();
    expect(screen.queryByText(/Without asking/)).toBeNull();
    expect(seen.some((s) => s.url === '/api/permissions')).toBe(false);
  });
});

describe('issue 205 step 6: proposal card presentation', () => {
  it('a delete card has a danger Approve that names what is deleted; Decline comes first', async () => {
    await signInAndAsk();
    const approve = screen.getByRole('button', { name: /^Approve/ });
    expect(approve.className).toContain('cds--btn--danger');
    expect(approve.textContent).toMatch(/delete/i);
    expect(approve.textContent).toContain('old-data');
    const decline = screen.getByRole('button', { name: 'Decline' });
    expect(Boolean(decline.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(document.activeElement).not.toBe(approve);
  });

  it('a card that does not delete keeps a primary Approve', async () => {
    await signInAndAsk(useServerCard());
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve.className).toContain('cds--btn--primary');
  });

  it('shows risk as a coloured tag with an icon and words, and the fields as a structured list', async () => {
    await signInAndAsk(useServerCard());
    const tag = screen.getByText('High risk').closest('.cds--tag') as HTMLElement;
    expect(tag.className).toContain('cds--tag--red');
    expect(tag.querySelector('svg')).not.toBeNull();
    const row = screen.getByText('Region').closest('[role="row"]');
    expect(row!.textContent).toContain('eu-de');
    expect(screen.getByRole('region', { name: 'Approval needed' }).querySelector('dl')).toBeNull();
  });

  it('a medium-risk card is magenta, not warm gray', async () => {
    cardEvents = defaultCardEvents().map((e) => (e.event === 'proposal' ? { ...e, data: { ...e.data, proposal: { ...proposal, kind: 'stop_server' as Proposal['kind'], risk: 'medium' as const, summary: 'Stop it' } } } : e));
    await signInAndAsk('Stop it');
    expect((screen.getByText('Medium risk').closest('.cds--tag') as HTMLElement).className).toContain('cds--tag--magenta');
  });
});
