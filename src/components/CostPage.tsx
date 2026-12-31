import { useEffect, useMemo, useState } from 'react';
import PageHeading from './PageHeading';
import { formatTime as when } from './formatTime';
import { InlineNotification, Tab, TabList, TabPanel, TabPanels, Tabs } from '@carbon/react';
import DataTableView, { StatusTag, type TableColumn } from './DataTableView';
import { ApiError, getApprovals, getCosts } from '../api/client';
import type { ApprovalRow, CostMonth, CostQuestion, CostSummary } from '../../server/src/changes/recordsView';
import { MODEL_NAMES } from './keyField';

type Kind = Parameters<typeof StatusTag>[0]['kind'];
const RESULT: Record<ApprovalRow['result'], { label: string; kind: Kind }> = {
  declined: { label: 'Declined', kind: 'neutral' },
  succeeded: { label: 'Done', kind: 'success' },
  partly: { label: 'Partly done', kind: 'warning' },
  failed: { label: 'Failed', kind: 'error' },
  unknown: { label: 'Not known', kind: 'neutral' },
};
const READBACK: Record<ApprovalRow['readback'], { label: string; kind: Kind }> = {
  shown: { label: 'Shown by a fresh read', kind: 'success' },
  not_verified: { label: 'Not verified', kind: 'warning' },
  none: { label: 'No read-back', kind: 'neutral' },
};

const modelName = (m: string): string => MODEL_NAMES[m as keyof typeof MODEL_NAMES] ?? m;
const withVersion = (m: string, v: string): string => (v && v !== 'unknown' ? `${modelName(m)} ${v}` : modelName(m));
const money = (c: { cost_usd?: number; bobcoins?: number }): string =>
  c.bobcoins !== undefined ? `${c.bobcoins.toFixed(3)} Bobcoins` : c.cost_usd === undefined ? 'Not known' : `$${c.cost_usd.toFixed(2)}`;

/** Where a card pinned its change, in one line; empty when the card's record is not stored. */
function placeText(place: unknown): string {
  const p = place as { account?: { name?: string }; region?: string; resource_group?: { name?: string }; cluster?: { name?: string } } | null;
  return [p?.account?.name, p?.region, p?.resource_group?.name, p?.cluster?.name].filter((x): x is string => typeof x === 'string' && x !== '').join(', ');
}

type MonthRow = { id: string; m: CostMonth };
type QuestionRow = { id: string; q: CostQuestion };
type ApprovalTableRow = { id: string; a: ApprovalRow };

// The Cost columns are not sortable: one column holds dollars and Bobcoins, which must not be ordered against each other.
const MONTH_COLUMNS: TableColumn<MonthRow>[] = [
  { key: 'month', header: 'Month', value: (r) => r.m.month, sortable: true },
  { key: 'model', header: 'Model', value: (r) => modelName(r.m.model), sortable: true },
  { key: 'questions', header: 'Questions', value: (r) => r.m.questions, sortable: true },
  { key: 'cost', header: 'Cost', value: (r) => money(r.m) },
  { key: 'cap_hits', header: 'Runs that hit the cap', value: (r) => r.m.cap_hits, sortable: true },
];

const QUESTION_COLUMNS: TableColumn<QuestionRow>[] = [
  { key: 'time', header: 'When', value: (r) => r.q.time, render: (r) => when(r.q.time), sortable: true },
  { key: 'model', header: 'Model', value: (r) => withVersion(r.q.model, r.q.model_version), sortable: true },
  { key: 'cost', header: 'Cost', value: (r) => money(r.q) },
  { key: 'cap_hit', header: 'Hit the cap', value: (r) => (r.q.cap_hit ? 'Yes' : 'No'), render: (r) => <StatusTag label={r.q.cap_hit ? 'Yes' : 'No'} kind={r.q.cap_hit ? 'warning' : 'neutral'} />, sortable: true },
];

const APPROVAL_COLUMNS: TableColumn<ApprovalTableRow>[] = [
  { key: 'time', header: 'When', value: (r) => r.a.time, render: (r) => when(r.a.time), sortable: true },
  { key: 'who', header: 'Who', value: (r) => r.a.who, sortable: true },
  { key: 'lines', header: 'What ran', value: (r) => r.a.lines.map(String).join(' '), render: (r) => r.a.lines.map((l, i) => <div key={i}>{String(l)}</div>) },
  { key: 'place', header: 'Where', value: (r) => placeText(r.a.place) },
  { key: 'preview', header: 'Preview', value: (r) => r.a.preview ?? '' },
  { key: 'result', header: 'Result', value: (r) => RESULT[r.a.result].label, render: (r) => <StatusTag {...RESULT[r.a.result]} />, sortable: true },
  { key: 'readback', header: 'Read back', value: (r) => READBACK[r.a.readback].label, render: (r) => <StatusTag {...READBACK[r.a.readback]} />, sortable: true },
  { key: 'model', header: 'Model', value: (r) => withVersion(r.a.model, r.a.model_version), sortable: true },
];

export default function CostPage() {
  const [approvals, setApprovals] = useState<ApprovalRow[] | null>(null);
  const [costs, setCosts] = useState<CostSummary | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const fail = (e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load this page.');
    getApprovals().then(setApprovals, fail);
    getCosts().then(setCosts, fail);
  }, []);

  const monthRows = useMemo(() => costs && costs.months.map((m) => ({ id: `${m.month}-${m.model}`, m })), [costs]);
  const questionRows = useMemo(() => costs && costs.questions.map((q, i) => ({ id: `${q.time}-${i}`, q })), [costs]);
  const approvalRows = useMemo(() => approvals && approvals.map((a) => ({ id: `${a.card_id}-${a.time}`, a })), [approvals]);

  return (
    <section className="page" aria-label="Approvals and cost">
      <PageHeading title="Approvals and cost" description="The changes you approved and how each one ended, and what each question cost. Records are kept on this computer until you delete them. Only you can see them." />
      {error && <InlineNotification kind="error" title="Approvals and cost" subtitle={error} hideCloseButton lowContrast />}
      {!error && (
        <Tabs>
          <TabList aria-label="Approvals and cost" contained>
            <Tab>Cost per month</Tab>
            <Tab>Cost per question</Tab>
            <Tab>Approvals</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>
              {costs && (
                <p>
                  Claude and OpenRouter are counted in US dollars. Bob is counted in Bobcoins and is not turned into dollars. Bob stops a question at {costs.bob_cap_bobcoins} Bobcoins.
                </p>
              )}
              <DataTableView title="Cost per month" columns={MONTH_COLUMNS} rows={monthRows} searchLabel="Search cost per month" emptyText="No questions recorded yet." />
            </TabPanel>
            <TabPanel>
              <DataTableView title="Cost per question" columns={QUESTION_COLUMNS} rows={questionRows} searchLabel="Search cost per question" emptyText="No questions recorded yet." />
            </TabPanel>
            <TabPanel>
              <DataTableView title="Approvals" columns={APPROVAL_COLUMNS} rows={approvalRows} searchLabel="Search approvals" emptyText="No approvals recorded yet." />
            </TabPanel>
          </TabPanels>
        </Tabs>
      )}
    </section>
  );
}
