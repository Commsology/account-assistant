import { useEffect, useMemo, useState } from 'react';
import PageHeading from './PageHeading';
import { formatTime } from './formatTime';
import { InlineNotification } from '@carbon/react';
import DataTableView, { type TableColumn } from './DataTableView';
import { Tag } from '@carbon/react';
import { ApiError, getRecords, type RecordRow } from '../api/client';

/** One line for a record. Never the whole detail. */
function describe(r: RecordRow): string {
  const d = r.detail;
  const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  if (text(d.summary)) return text(d.summary)!;
  // Issue 207: the user's decision on Bob's licence. It is not an approval of any change.
  if (r.type === 'decision' && d.kind === 'bob_licence') return `Bob's licence: ${d.decision === 'accept' ? 'accepted' : 'declined'}`;
  if (r.type === 'tool_call') return `${text(d.tool) ?? 'tool'}${d.is_error ? ' (failed)' : ''}`;
  if (r.type === 'apply') return `${text(d.kind) ?? 'change'}: ${d.ok ? 'applied' : text(d.reason) ?? 'not done'}`;
  // 'verify' and 'setting' records are no longer written; they stay here so that older records (kept 90 days) still read.
  if (r.type === 'verify') return d.verified ? 'checked with a fresh read' : 'not yet shown by a fresh read';
  if (r.type === 'setting') return `${text(d.group) ?? 'setting'}: ${d.auto ? 'do it without asking' : 'ask me first'}`;
  return text(d.decision) ?? text(d.kind) ?? '';
}

type Row = { id: string; record: RecordRow };

const COLUMNS: TableColumn<Row>[] = [
  { key: 'time', header: 'Time', value: (r) => r.record.time, render: (r) => formatTime(r.record.time), sortable: true },
  { key: 'type', header: 'Type', value: (r) => r.record.type, render: (r) => <Tag type="cool-gray" size="md">{r.record.type}</Tag>, sortable: true },
  { key: 'model', header: 'Model', value: (r) => r.record.model, render: (r) => <Tag type="outline" size="md">{r.record.model}</Tag>, sortable: true },
  { key: 'what', header: 'What', value: (r) => describe(r.record) },
];

export default function RecordsPage() {
  const [rows, setRows] = useState<RecordRow[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getRecords().then(setRows, (e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load your records.'));
  }, []);

  const table = useMemo(() => rows && rows.map((record, i) => ({ id: `${record.time}-${i}`, record })), [rows]);

  return (
    <section className="page" aria-label="Records">
      <PageHeading title="Records" description="Everything the assistant did for you, kept on this computer until you delete it. Only you can see it." />
      {error && <InlineNotification kind="error" title="Records" subtitle={error} hideCloseButton lowContrast />}
      {!error && <DataTableView title="Record list" columns={COLUMNS} rows={table} searchLabel="Search records" emptyText="Nothing recorded yet." />}
    </section>
  );
}
