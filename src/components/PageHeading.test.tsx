import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import PageHeading from './PageHeading';

afterEach(cleanup);

describe('PageHeading', () => {
  it('shows the one h1 and the description inside a Carbon grid column', () => {
    const { container } = render(<PageHeading title="Records" description="What the assistant did." />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Records' })).toBeTruthy();
    expect(screen.getByText('What the assistant did.')).toBeTruthy();
    const header = container.querySelector('.page-header')!;
    expect(header.querySelector('.cds--css-grid [class*="col-span"], .cds--grid [class*="col"]')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull();
  });

  it('shows a breadcrumb above the title, with the current page marked and the parent clickable', () => {
    const onClick = vi.fn();
    render(<PageHeading title="Design v2" breadcrumbs={[{ label: 'Deployments', onClick }]} />);
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    fireEvent.click(within(nav).getByRole('link', { name: 'Deployments' }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Design v2');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});
