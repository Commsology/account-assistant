import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DocumentView from './DocumentView';
import * as client from '../api/client';

vi.mock('../api/client', async (orig) => ({
  ...(await orig<typeof import('../api/client')>()),
  getDocument: vi.fn(),
  getComments: vi.fn(),
  addComment: vi.fn(),
  downloadDocument: vi.fn(),
  getDiscountNote: vi.fn(),
}));

const sdd = { deploymentId: 'd-1', kind: 'sdd' as const, version: 2, title: 'Design v2' };
const comments = [
  { id: 'c-1', sdd_version: 1, section: 'Network', text: 'old open one', time: 't', status: 'open' as const },
  { id: 'c-2', sdd_version: 2, section: 'Overview', text: 'answered one', time: 't', status: 'answered' as const, answered: { version: 3, reply: 'Done in v3', time: 't' } },
  { id: 'c-3', sdd_version: 2, section: 'Overview', text: 'open <script>alert(1)</script>', time: 't', status: 'open' as const },
];

beforeEach(() => {
  vi.mocked(client.getDocument).mockResolvedValue('<p>doc</p>');
  vi.mocked(client.getComments).mockResolvedValue({ sections: ['Overview', 'Network'], comments, state: 'validated' });
  vi.mocked(client.downloadDocument).mockResolvedValue();
  vi.mocked(client.getDiscountNote).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function phoneWidth(narrow: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: narrow && query.includes('max-width'), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

describe('DocumentView', () => {
  it('at phone width the Document and Comments views are tabs, and the Comments tab shows the panel', async () => {
    phoneWidth(true);
    const { container } = render(<DocumentView doc={sdd} onBack={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Document' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Comments' }));
    expect(await screen.findByText('answered one')).toBeTruthy();
    await waitFor(() => expect(container.querySelector('iframe')).toBeTruthy());
    vi.unstubAllGlobals();
  });
  it('at phone width an as-built document has no tabs', async () => {
    phoneWidth(true);
    const { container } = render(<DocumentView doc={{ deploymentId: 'd-1', kind: 'as-built', version: 1, title: 'AB' }} onBack={() => {}} />);
    await waitFor(() => expect(container.querySelector('iframe')).toBeTruthy());
    expect(screen.queryByRole('tab')).toBeNull();
    vi.unstubAllGlobals();
  });
  it('at wider widths the document and comments sit side by side with no tabs', async () => {
    phoneWidth(false);
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByRole('complementary', { name: 'Comments' });
    expect(screen.queryByRole('tab')).toBeNull();
    vi.unstubAllGlobals();
  });
  it("shows the account's expected bill above a design when the app knows the discount, and asks nothing for a laptop document", async () => {
    vi.mocked(client.getDiscountNote).mockResolvedValue("Expected bill (an estimate): this account's recent discount is about 51% on Kubernetes Service (49% overall, in November 2026), so expect roughly 14,519 USD a month instead of the 29,630.7 USD list price.");
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    expect(await screen.findByText(/about 51% on Kubernetes Service/)).toBeTruthy();
    expect(client.getDiscountNote).toHaveBeenCalledWith('d-1');
    cleanup();
    vi.mocked(client.getDiscountNote).mockClear();
    render(<DocumentView doc={{ kind: 'local', files: { html: '/api/work/c/design-x-v1.html', docx: '', drawio: '' }, title: 'Local' } as never} onBack={() => {}} />);
    await waitFor(() => expect(client.getDocument).toHaveBeenCalled());
    expect(client.getDiscountNote).not.toHaveBeenCalled();
  });
  it('the download buttons carry the Download icon', async () => {
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    for (const name of [/Download Word/, /Download diagram/]) {
      expect(screen.getByRole('button', { name }).querySelector('svg')).toBeTruthy();
    }
  });
  it('the iframe has sandbox="" and no allow-scripts', async () => {
    const { container } = render(<DocumentView doc={sdd} onBack={() => {}} />);
    await waitFor(() => expect(container.querySelector('iframe')).toBeTruthy());
    const f = container.querySelector('iframe')!;
    expect(f.getAttribute('sandbox')).toBe('');
    expect(f.getAttribute('srcdoc')).toBe('<p>doc</p>');
  });
  it('an sdd shows its comments, open and answered, with the answering version and reply', async () => {
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    const panel = await screen.findByRole('complementary', { name: 'Comments' });
    await screen.findByText('answered one');
    expect(panel.textContent).toContain('answered one');
    expect(panel.textContent).toContain('Answered by version 3: Done in v3');
    expect(panel.textContent).toContain('Open');
    expect(panel.textContent).toContain('old open one');
    const text = panel.textContent ?? '';
    expect(text.indexOf('answered one')).toBeLessThan(text.indexOf('old open one'));
  });
  it('closed comment shows its reason and is not counted as open', async () => {
    vi.mocked(client.getComments).mockResolvedValue({ sections: ['Overview'], state: 'deploying', comments: [{ id: 'c-1', sdd_version: 2, section: 'Overview', text: 'shut one', time: 't', status: 'closed', closed: { time: 't', reason: 'Closed: approved before an answer' } }] });
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    const panel = await screen.findByRole('complementary', { name: 'Comments' });
    await screen.findByText('shut one');
    expect(panel.textContent).toContain('Closed: approved before an answer');
    expect(panel.textContent).not.toContain('Open');
  });
  it('adding a comment posts the section and text and shows the new comment as open', async () => {
    vi.mocked(client.addComment).mockResolvedValue({ id: 'c-9', sdd_version: 2, section: 'Network', text: 'brand new', time: 't', status: 'open' });
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('answered one');
    fireEvent.change(screen.getByLabelText('Section'), { target: { value: 'Network' } });
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'brand new' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    await screen.findByText('brand new');
    expect(client.addComment).toHaveBeenCalledWith('d-1', 2, { section: 'Network', text: 'brand new' });
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('');
  });
  it('an empty or 1001-character text cannot be submitted', async () => {
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByLabelText('Comment');
    const add = screen.getByRole('button', { name: 'Add comment' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'x'.repeat(1001) } });
    expect(add.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'x'.repeat(1000) } });
    expect(add.disabled).toBe(false);
  });
  it.each(['deploying', 'deployed', 'deploy_failed', 'removing', 'remove_failed', 'removed'])('keeps the comment list but hides the form when the deployment is %s', async (state) => {
    vi.mocked(client.getComments).mockResolvedValue({ sections: ['Overview'], comments, state });
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('answered one');
    expect(screen.queryByLabelText('Comment')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add comment' })).toBeNull();
  });
  it('an as-built document shows no comment panel', async () => {
    const { container } = render(<DocumentView doc={{ deploymentId: 'd-1', kind: 'as-built', version: 1, title: 'AB' }} onBack={() => {}} />);
    await waitFor(() => expect(container.querySelector('iframe')).toBeTruthy());
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
    expect(client.getComments).not.toHaveBeenCalled();
  });
  it('Download Word and Download diagram call downloadDocument with the right format', async () => {
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('answered one');
    fireEvent.click(screen.getByRole('button', { name: 'Download Word' }));
    expect(client.downloadDocument).toHaveBeenLastCalledWith(expect.objectContaining({ deploymentId: 'd-1', kind: 'sdd', version: 2 }), 'word');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Download Word' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Download diagram (.drawio.svg)' }));
    expect(client.downloadDocument).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sdd' }), 'diagram');
  });
  it('a server refusal on add shows its message and keeps the text in the box', async () => {
    vi.mocked(client.addComment).mockRejectedValue(new client.ApiError('This deployment has 100 open comments.', 400));
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByLabelText('Comment');
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    await screen.findByText('This deployment has 100 open comments.');
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('keep me');
  });
  it('comment text containing <script> is rendered as text', async () => {
    const { container } = render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('open <script>alert(1)</script>');
    expect(container.querySelector('script')).toBeNull();
  });
  it('a comments load failure shows the server message and no empty-list text', async () => {
    vi.mocked(client.getComments).mockRejectedValue(new client.ApiError('Deployments are unavailable right now.', 503));
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('Deployments are unavailable right now.');
    expect(screen.queryByText('No comments yet.')).toBeNull();
  });
  it('the panel shows loading, not "No comments yet.", until the comments arrive', async () => {
    vi.mocked(client.getComments).mockReturnValue(new Promise(() => {}));
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByRole('complementary', { name: 'Comments' });
    expect(screen.queryByText('No comments yet.')).toBeNull();
  });
  it('an answered comment with no answer details shows "Answered"', async () => {
    vi.mocked(client.getComments).mockResolvedValue({ sections: ['Overview'], state: 'validated', comments: [{ id: 'c-1', sdd_version: 2, section: 'Overview', text: 'odd', time: 't', status: 'answered' }] });
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    await screen.findByText('Answered');
  });
  it('a download failure shows a notification, and the button is disabled while it runs', async () => {
    let fail: (e: Error) => void = () => {};
    vi.mocked(client.downloadDocument).mockReturnValue(new Promise<void>((_, rej) => { fail = rej; }));
    render(<DocumentView doc={sdd} onBack={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Download Word' }));
    expect((screen.getByRole('button', { name: 'Download Word' }) as HTMLButtonElement).disabled).toBe(true);
    fail(new client.ApiError('No such design.', 404));
    await screen.findByText('No such design.');
    expect((screen.getByRole('button', { name: 'Download Word' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('the page opens a local document in a sandboxed frame, with downloads and no comment panel', async () => {
    const files = { html: '/api/work/c1/as-is-vpc-x-v1.html', docx: '/api/work/c1/as-is-vpc-x-v1.docx', drawio: '/api/work/c1/as-is-vpc-x-v1.drawio' };
    const local = { kind: 'local' as const, docKind: 'as-is' as const, files, title: 'As-is record of VPC x' };
    const { container } = render(<DocumentView doc={local} onBack={() => {}} />);
    await waitFor(() => expect(container.querySelector('iframe')).toBeTruthy());
    expect(client.getDocument).toHaveBeenCalledWith(expect.objectContaining({ kind: 'local', files }));
    const f = container.querySelector('iframe')!;
    expect(f.getAttribute('sandbox')).toBe('');
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
    expect(client.getComments).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Download Word' }));
    expect(client.downloadDocument).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'local' }), 'word');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Download Word' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Download diagram (.drawio)' }));
    expect(client.downloadDocument).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'local' }), 'diagram');
  });
});
