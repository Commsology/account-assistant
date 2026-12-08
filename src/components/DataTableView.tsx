import { useMemo, useState, type ReactNode } from 'react';
import {
  DataTable,
  DataTableSkeleton,
  Pagination,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  Tile,
  TableToolbar,
  TableToolbarContent,
  TableToolbarSearch,
  Tag,
} from '@carbon/react';

export type TableColumn<T> = {
  key: string;
  header: string;
  /** The plain value used to sort and to search. */
  value: (row: T) => string | number;
  /** What to show in the cell. Defaults to the plain value. */
  render?: (row: T) => ReactNode;
  sortable?: boolean;
};

export type DataTableViewProps<T extends { id: string }> = {
  title: string;
  description?: string;
  columns: TableColumn<T>[];
  /** null means the rows are still loading. */
  rows: T[] | null;
  searchLabel: string;
  emptyText?: string;
  pageSizes?: number[];
};

/** One Carbon table (named by its title and described by its description, so screen readers read both) for every list page: sorting, search, paging, and plain-word empty and loading states. */
export default function DataTableView<T extends { id: string }>({
  title,
  description,
  columns,
  rows,
  searchLabel,
  emptyText = 'Nothing here yet.',
  pageSizes = [10, 25, 50],
}: DataTableViewProps<T>) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(pageSizes[0]);

  const byId = useMemo(() => new Map((rows ?? []).map((r) => [r.id, r])), [rows]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows ?? [];
    return (rows ?? []).filter((r) => columns.some((c) => String(c.value(r)).toLowerCase().includes(q)));
  }, [rows, search, columns]);

  if (rows === null) {
    return (
      <div aria-busy="true">
        <DataTableSkeleton headers={columns.map((c) => ({ key: c.key, header: c.header }))} rowCount={5} showToolbar={false} />
        <p role="status">{`Loading ${title}...`}</p>
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <Tile role="status">
        <h2 className="cds--type-heading-03">{title}</h2>
        <p>{emptyText}</p>
      </Tile>
    );
  }

  const headers = columns.map((c) => ({ key: c.key, header: c.header, isSortable: c.sortable === true }));
  const data = shown.map((r) => ({ id: r.id, ...Object.fromEntries(columns.map((c) => [c.key, c.value(r)])) }));

  return (
    <DataTable rows={data} headers={headers} isSortable>
      {({ rows: sorted, headers: hs, getTableProps, getTableContainerProps, getHeaderProps, getRowProps, getToolbarProps }) => {
        const start = (page - 1) * pageSize;
        const visible = sorted.slice(start, start + pageSize);
        return (
          <TableContainer {...getTableContainerProps()} title={title} description={description}>
            <TableToolbar {...getToolbarProps()}>
              <TableToolbarContent>
                <TableToolbarSearch
                  persistent
                  labelText={searchLabel}
                  placeholder={searchLabel}
                  onChange={(_e, value) => {
                    setSearch(value ?? '');
                    setPage(1);
                  }}
                />
              </TableToolbarContent>
            </TableToolbar>
            <Table {...getTableProps()}>
              <TableHead>
                <TableRow>
                  {hs.map((h) => {
                    const { key, ...props } = getHeaderProps({ header: h });
                    return <TableHeader key={key} {...props}>{h.header}</TableHeader>;
                  })}
                </TableRow>
              </TableHead>
              <TableBody>
                {visible.map((row) => {
                  const { key, ...props } = getRowProps({ row });
                  const original = byId.get(row.id)!;
                  return (
                    <TableRow key={key} {...props}>
                      {columns.map((c) => (
                        <TableCell key={c.key}>{c.render ? c.render(original) : String(c.value(original))}</TableCell>
                      ))}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {sorted.length === 0 && <p role="status" className="data-table-view__none">{`Nothing matches "${search.trim()}".`}</p>}
            <Pagination
              page={page}
              pageSize={pageSize}
              pageSizes={pageSizes}
              totalItems={sorted.length}
              onChange={({ page: p, pageSize: s }) => {
                setPage(p);
                setPageSize(s);
              }}
            />
          </TableContainer>
        );
      }}
    </DataTable>
  );
}

const KINDS = {
  success: 'green',
  error: 'red',
  warning: 'magenta',
  info: 'blue',
  neutral: 'gray',
} as const;

/** Status as a Carbon Tag: a colour and its words, so colour is never the only signal. */
export function StatusTag({ label, kind }: { label: string; kind: keyof typeof KINDS }) {
  return <Tag type={KINDS[kind]} size="md">{label}</Tag>;
}
