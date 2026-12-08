import { useEffect, useRef, useState } from 'react';
import PageHeading from '../components/PageHeading';
import { formatTime } from '../components/formatTime';
import { Button, ButtonSet, InlineLoading, InlineNotification, Link } from '@carbon/react';
import DataTableView, { StatusTag, type TableColumn } from '../components/DataTableView';
import DiscountNote from '../components/DiscountNote';
import { ApiError, getDeployment, listDeployments, regenerateAsBuilt, type DeploymentDetail, type DeploymentRow, type DocumentRef } from '../api/client';

const POLL_MS = 15_000;
const MOVING = ['validating', 'deploying', 'removing'];

const STATES: Record<string, { label: string; kind: 'success' | 'error' | 'warning' | 'info' | 'neutral' }> = {
  validating: { label: 'Validating', kind: 'info' },
  validated: { label: 'Validated', kind: 'neutral' },
  validation_failed: { label: 'Validation failed', kind: 'error' },
  deploying: { label: 'Deploying', kind: 'info' },
  deployed: { label: 'Deployed', kind: 'success' },
  deploy_failed: { label: 'Deploy failed', kind: 'error' },
  removing: { label: 'Removing', kind: 'info' },
  removed: { label: 'Removed', kind: 'neutral' },
  remove_failed: { label: 'Remove failed', kind: 'error' },
};
const stateLabel = (s: string) => STATES[s]?.label ?? s;
const StateTag = ({ state }: { state: string }) => <StatusTag label={stateLabel(state)} kind={STATES[state]?.kind ?? 'neutral'} />;

export default function DeploymentsPage({ onOpenDocument }: { onOpenDocument: (doc: DocumentRef & { title: string }) => void }) {
  const [rows, setRows] = useState<DeploymentRow[] | null>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [detail, setDetail] = useState<DeploymentDetail | null>(null);
  const [error, setError] = useState('');
  const [regenError, setRegenError] = useState('');
  const [regenNote, setRegenNote] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const columns: TableColumn<DeploymentRow>[] = [
    {
      key: 'name',
      header: 'Name',
      sortable: true,
      value: (r) => r.name,
      render: (r) => (
        <Link
          href="#"
          onClick={(e: React.MouseEvent) => {
            e.preventDefault();
            setSelected(r.id);
          }}
        >
          {r.name}
        </Link>
      ),
    },
    { key: 'state', header: 'State', sortable: true, value: (r) => stateLabel(r.state), render: (r) => <StateTag state={r.state} /> },
    { key: 'region', header: 'Region', sortable: true, value: (r) => r.region },
    { key: 'created', header: 'Created', sortable: true, value: (r) => r.created, render: (r) => formatTime(r.created) },
  ];

  useEffect(() => {
    listDeployments().then(setRows, (e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load your deployments.'));
  }, []);

  // Load the chosen deployment, and keep reading it only while it is changing.
  useEffect(() => {
    if (!selected) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The last state seen, so a failed read does not stop the polling of something that is still moving.
    let moving = MOVING.includes(rowsRef.current?.find((r) => r.id === selected)?.state ?? '');
    const load = () =>
      getDeployment(selected).then(
        (d) => {
          if (!live) return;
          setDetail(d);
          setError('');
          const before = rowsRef.current?.find((x) => x.id === d.id)?.state;
          if (before && before !== d.state) setAnnouncement(`${d.name} is now ${stateLabel(d.state).toLowerCase()}.`);
          setRows((r) => r && r.map((x) => (x.id === d.id ? { ...x, state: d.state } : x)));
          moving = MOVING.includes(d.state);
          if (moving) timer = setTimeout(load, POLL_MS);
        },
        (e: unknown) => {
          if (!live) return;
          setError(e instanceof ApiError ? e.message : 'Could not load the deployment.');
          if (moving) timer = setTimeout(load, POLL_MS);
        },
      );
    setDetail(null);
    setRegenError('');
    setRegenerating(false);
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [selected]);

  const regenerate = (id: string) => {
    if (regenerating) return;
    setRegenerating(true);
    setRegenError('');
    setRegenNote('');
    const current = () => selectedRef.current === id;
    regenerateAsBuilt(id).then(
      (r) => {
        if (!current()) return;
        if (r.reused) setRegenNote(`Version ${r.version} was made less than a minute ago; showing it.`);
        getDeployment(id).then(
          (d) => {
            if (!current()) return;
            setDetail(d);
            setRegenerating(false);
          },
          () => {
            if (!current()) return;
            setRegenError(`Version ${r.version} was added, but the page could not be refreshed.`);
            setRegenerating(false);
          },
        );
      },
      (e: unknown) => {
        if (!current()) return;
        setRegenError(e instanceof ApiError ? e.message : 'Could not regenerate the as-built document.');
        setRegenerating(false);
      },
    );
  };

  return (
    <section className="page" aria-label="Deployments">
      <PageHeading title="Deployments" description="Everything you have asked the assistant to deploy. Only you can see it." />
      {error && <InlineNotification kind="error" title="Deployments" subtitle={error} hideCloseButton lowContrast />}
      <p role="status" aria-label="Deployment state changes" className="cds--visually-hidden">{announcement}</p>
      {rows && (
        <DataTableView
          title="Your deployments"
          columns={columns}
          rows={rows}
          searchLabel="Search deployments"
          emptyText="No deployments yet. Ask the assistant to deploy something and it will appear here."
        />
      )}
      {selected && !detail && !error && <InlineLoading description="Loading…" />}
      {detail && (
        <div className="deployment-detail" aria-label={`Details of ${detail.name}`}>
          <h2>{detail.name}</h2>
          <p aria-live="polite">State: <StateTag state={detail.state} /></p>
          {detail.error && <InlineNotification kind="error" title="IBM Cloud Projects" subtitle={detail.error} hideCloseButton lowContrast />}
          {detail.engine === 'cluster' && detail.cluster && (
            <>
              <p>Server type: {detail.cluster.flavor}, {detail.cluster.workers_per_zone} per zone</p>
              <p>Zones: {detail.cluster.zones.map((z) => z.zone).join(', ')}</p>
              {detail.cluster_preview?.price ? (
                <p>Price: {detail.cluster_preview.price.per_hour} USD an hour (about {detail.cluster_preview.price.per_month} USD a month) at list price. Your account may have a discount.</p>
              ) : (
                detail.cluster_preview?.price_note && <p>{detail.cluster_preview.price_note}</p>
              )}
            </>
          )}
          <DiscountNote deploymentId={detail.id} />
          {detail.note && <p>{detail.note}</p>}
          <ButtonSet className="deployment-detail__documents">
            {(detail.sdd ?? []).map((s) => {
              const open = (detail.comments ?? []).filter((c) => c.sdd_version === s.version && c.status === 'open').length;
              return (
                <Button key={s.version} kind="tertiary" size="sm" onClick={() => onOpenDocument({ deploymentId: detail.id, kind: 'sdd', version: s.version, title: `Design for ${detail.name} (version ${s.version})` })}>
                  Open design (version {s.version}){open > 0 ? ` (${open} open comment${open === 1 ? '' : 's'})` : ''}
                </Button>
              );
            })}
            {Array.from({ length: Array.isArray(detail.as_built) ? detail.as_built.length : detail.as_built ? 1 : 0 }, (_, i) => i + 1).map((n) => (
              <Button key={`ab-${n}`} kind="tertiary" size="sm" onClick={() => onOpenDocument({ deploymentId: detail.id, kind: 'as-built', version: n, title: `As built: ${detail.name} (version ${n})` })}>
                Open as-built document (version {n})
              </Button>
            ))}
            {detail.state === 'deployed' && (
              <Button kind="secondary" size="sm" disabled={regenerating} onClick={() => regenerate(detail.id)}>
                Regenerate as-built document
              </Button>
            )}
          </ButtonSet>
          {regenNote && <InlineNotification kind="info" title="As-built document" subtitle={regenNote} hideCloseButton lowContrast />}
          {regenError && <InlineNotification kind="error" title="As-built document" subtitle={regenError} hideCloseButton lowContrast />}
        </div>
      )}
    </section>
  );
}
