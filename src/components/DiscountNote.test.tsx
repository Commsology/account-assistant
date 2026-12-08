import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import DiscountNote from './DiscountNote';
import { getDiscountNote } from '../api/client';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const stub = (f: () => Promise<Response>) => {
  sessionStorage.setItem('aa.session', 'tok');
  const fn = vi.fn(f);
  vi.stubGlobal('fetch', fn);
  return fn;
};

describe('getDiscountNote', () => {
  it('gives the text the laptop app answered, for that deployment', async () => {
    const f = stub(async () => answer(200, { text: 'Expected bill (an estimate): about 50%.' }));
    expect(await getDiscountNote('d-1')).toBe('Expected bill (an estimate): about 50%.');
    expect((f.mock.calls[0] as unknown[])[0]).toBe('/api/discount/d-1');
  });
  it('gives nothing for {}, an error status or a failed request', async () => {
    stub(async () => answer(200, {}));
    expect(await getDiscountNote('d-1')).toBeUndefined();
    stub(async () => answer(404, { error: 'Not found' }));
    expect(await getDiscountNote('d-1')).toBeUndefined();
    stub(async () => { throw new Error('offline'); });
    expect(await getDiscountNote('d-1')).toBeUndefined();
  });
});

describe('DiscountNote', () => {
  it('shows the text when there is one, and nothing otherwise', async () => {
    stub(async () => answer(200, { text: 'Expected bill (an estimate): about 50%.' }));
    render(<DiscountNote deploymentId="d-1" />);
    expect(await screen.findByText('Expected bill (an estimate): about 50%.')).toBeTruthy();
    cleanup();
    const f = stub(async () => answer(200, {}));
    const { container } = render(<DiscountNote deploymentId="d-1" />);
    await waitFor(() => expect(f).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
