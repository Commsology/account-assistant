import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import DataTableView, { StatusTag, type TableColumn } from './DataTableView';

type Item = { id: string; name: string; size: number; state: string };
const items: Item[] = [
  { id: 'a', name: 'Charlie', size: 3, state: 'done' },
  { id: 'b', name: 'Alpha', size: 10, state: 'failed' },
  { id: 'c', name: 'Bravo', size: 2, state: 'done' },
];
const columns: TableColumn<Item>[] = [
  { key: 'name', header: 'Name', value: (r) => r.name, sortable: true },
  { key: 'size', header: 'Size', value: (r) => r.size, sortable: true },
  { key: 'state', header: 'State', value: (r) => r.state, render: (r) => <StatusTag label={r.state} kind={r.state === 'failed' ? 'error' : 'success'} /> },
];
const base = { title: 'Things', description: 'All the things.', columns, rows: items, searchLabel: 'Search things' };

afterEach(cleanup);

const names = () => screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent);

describe('DataTableView', () => {
  it('shows the title, the description and the column headers', () => {
    render(<DataTableView {...base} />);
    expect(screen.getByText('Things')).toBeTruthy();
    expect(screen.getByText('All the things.')).toBeTruthy();
    for (const h of ['Name', 'Size', 'State']) expect(screen.getByRole('columnheader', { name: new RegExp(h) })).toBeTruthy();
  });

  it('names the table by its title and describes it by its description', () => {
    render(<DataTableView {...base} />);
    const table = screen.getByRole('table', { name: 'Things' });
    expect(table.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('sorts a sortable column and reports it with aria-sort', () => {
    render(<DataTableView {...base} />);
    const header = screen.getByRole('columnheader', { name: /Name/ });
    expect(header.getAttribute('aria-sort')).toBe('none');
    fireEvent.click(within(header).getByRole('button'));
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    expect(names()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    fireEvent.click(within(header).getByRole('button'));
    expect(header.getAttribute('aria-sort')).toBe('descending');
    expect(names()).toEqual(['Charlie', 'Bravo', 'Alpha']);
  });

  it('sorts numbers as numbers', () => {
    render(<DataTableView {...base} />);
    fireEvent.click(within(screen.getByRole('columnheader', { name: /Size/ })).getByRole('button'));
    expect(names()).toEqual(['Bravo', 'Charlie', 'Alpha']);
  });

  it('makes sortable columns reachable by keyboard: each is a button', () => {
    render(<DataTableView {...base} />);
    expect(within(screen.getByRole('columnheader', { name: /Name/ })).getByRole('button').tagName).toBe('BUTTON');
    expect(within(screen.getByRole('columnheader', { name: /State/ })).queryByRole('button')).toBeNull();
  });

  it('filters rows with a labelled search box', () => {
    render(<DataTableView {...base} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search things' }), { target: { value: 'brav' } });
    expect(names()).toEqual(['Bravo']);
  });

  it('says plainly when a search finds nothing', () => {
    render(<DataTableView {...base} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search things' }), { target: { value: 'zzz' } });
    expect(screen.getByText('Nothing matches "zzz".')).toBeTruthy();
  });

  it('pages the rows and lets the reader choose the page size', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, name: `Row ${String(i).padStart(2, '0')}`, size: i, state: 'done' }));
    render(<DataTableView {...base} rows={many} pageSizes={[5, 10]} />);
    expect(names()).toHaveLength(5);
    const size = screen.getByRole('combobox', { name: /items per page/i });
    fireEvent.change(size, { target: { value: '10' } });
    expect(names()).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: /next page/i }));
    expect(names()).toHaveLength(2);
  });

  it('sorts all pages, not only the visible one', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, name: `Row ${String(i).padStart(2, '0')}`, size: i, state: 'done' }));
    render(<DataTableView {...base} rows={many} pageSizes={[5, 10]} />);
    const header = screen.getByRole('columnheader', { name: /Size/ });
    fireEvent.click(within(header).getByRole('button'));
    fireEvent.click(within(header).getByRole('button'));
    expect(names()[0]).toBe('Row 11');
  });

  it('shows an empty state in plain words', () => {
    render(<DataTableView {...base} rows={[]} emptyText="Nothing here yet." />);
    expect(screen.getByText('Nothing here yet.').closest('.cds--tile')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows a loading state that is announced as busy', () => {
    const { container } = render(<DataTableView {...base} rows={null} />);
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText('Loading Things...')).toBeTruthy();
  });

  it('keeps the table inside a container that scrolls sideways', () => {
    const { container } = render(<DataTableView {...base} />);
    expect(container.querySelector('.cds--data-table-content table')).toBeTruthy();
  });
});

describe('StatusTag', () => {
  it('shows its label as text and a colour, never colour alone', () => {
    const { container } = render(<StatusTag label="failed" kind="error" />);
    expect(screen.getByText('failed')).toBeTruthy();
    expect(container.querySelector('.cds--tag--red')).toBeTruthy();
  });
});
