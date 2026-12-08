import { Button, InlineNotification, Tag } from '@carbon/react';
import { ApprovalFields, RiskTag } from './ApprovalFields';
import DeployInputs, { type InputLine } from './DeployInputs';
import DiscountNote from './DiscountNote';
import { approve, ApiError, type DocumentRef } from '../api/client';
import { useSession } from '../state/session';
import { addAppNote, patchProposal, type ProposalItem } from '../state/tasks';

/**
 * What the next question is told, in one line. It carries the kind, the ID and the outcome only:
 * a name from the account is free text and must not reach the model as the user's words.
 */
function noteFor(p: ProposalItem['proposal'], state: 'declined' | 'unknown' | 'refused', message?: string): string {
  const what = `${p.kind.replaceAll('_', ' ')} ${p.resource_id}${p.region ? ` in ${p.region}` : ''}${
    Array.isArray(p.params.tags) ? ` (tags: ${(p.params.tags as string[]).join(', ')})` : ''
  }`;
  if (state === 'declined') return `${what}: the user declined. Nothing was changed.`;
  if (state === 'unknown') return `${what}: IBM Cloud did not confirm it. It may have been made. Do not say it was or was not.`;
  return `${what}: not done (${message ?? 'refused'}). Nothing was changed.`;
}

const Outcome = ({ kind, children }: { kind: 'success' | 'info' | 'warning'; children: string | undefined }) => (
  <InlineNotification kind={kind} title="" subtitle={children} hideCloseButton lowContrast />
);

type OpenDocument = (doc: DocumentRef & { title: string }) => void;

export default function ApprovalCard({ item, taskId, onOpenDocument }: { item: ProposalItem; taskId: string; onOpenDocument?: OpenDocument }) {
  const { patchTask } = useSession();
  const p = item.proposal;
  const decided = item.state !== 'pending';

  async function decide(decision: 'approve' | 'decline') {
    if (decided) return;
    patchTask(taskId, (t) => patchProposal(t, p.id, { state: 'working' }));
    try {
      const r = await approve(item.token, decision);
      patchTask(taskId, (t) => {
        if (!r.ok) {
          const state = r.unknown ? 'unknown' : 'refused';
          return addAppNote(patchProposal(t, p.id, { state, message: r.reason }), noteFor(p, state, r.reason));
        }
        if (r.declined) return addAppNote(patchProposal(t, p.id, { state: 'declined' }), noteFor(p, 'declined'));
        return addAppNote(patchProposal(t, p.id, { state: 'applied', started: true, unrecorded: r.unrecorded, message: r.note }), `${p.kind.replaceAll('_', ' ')} ${p.resource_id}: approved and started. It runs on its own; do not say it has finished.${r.note ? ` ${r.note}` : ''}`);
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Something went wrong. Nothing was changed.';
      patchTask(taskId, (t) => patchProposal(t, p.id, { state: 'error', message }));
    }
  }

  const tags = Array.isArray(p.params.tags) ? (p.params.tags as string[]) : null;
  const rows = [
    { label: 'Action', value: p.kind.replaceAll('_', ' ') },
    {
      label: 'Resource',
      value: (
        <>
          <span>{p.resource_name}</span> <code>{p.resource_id}</code>
        </>
      ),
    },
    ...(tags ? [{ label: 'Tags', value: tags.map((t) => <Tag key={t} type="outline">{t}</Tag>) }] : []),
    { label: 'Region', value: p.region },
    { label: 'Account', value: p.account_id },
    { label: 'Risk', value: <RiskTag risk={p.risk} /> },
  ];
  const destructive = p.kind.startsWith('delete_') || p.kind === 'remove_deployment';

  return (
    <section className="approval" aria-label="Approval needed">
      <h3 className="approval__title">{p.summary}</h3>
      {p.kind === 'deploy_package' && <DiscountNote deploymentId={p.resource_id} />}
      <ApprovalFields rows={rows} />
      {p.kind === 'deploy_package' && Array.isArray(p.params.inputs) && <DeployInputs lines={p.params.inputs as InputLine[]} />}
      {p.kind === 'deploy_package' && typeof p.params.sdd_version === 'number' && (
        <Button
          size="sm"
          kind="tertiary"
          onClick={() => onOpenDocument?.({ deploymentId: p.resource_id, kind: 'sdd', version: p.params.sdd_version as number, title: `Design for ${p.resource_name}` })}
        >
          {`Open the design (version ${p.params.sdd_version})`}
        </Button>
      )}
      <div className="approval__buttons">
        {destructive ? (
          <>
            <Button size="sm" kind="secondary" disabled={decided} onClick={() => void decide('decline')}>
              Decline
            </Button>
            <Button size="sm" kind="danger" disabled={decided} onClick={() => void decide('approve')}>
              {`Approve ${p.kind === 'remove_deployment' ? 'removal' : 'delete'} of ${p.resource_name}`}
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" disabled={decided} onClick={() => void decide('approve')}>
              Approve
            </Button>
            <Button size="sm" kind="secondary" disabled={decided} onClick={() => void decide('decline')}>
              Decline
            </Button>
          </>
        )}
      </div>
      {item.state === 'applied' && (
        <Outcome kind={item.unrecorded ? 'warning' : 'success'}>
          {`${item.unrecorded ? 'Started, but the app could not save it. Refresh the Deployments page in a minute.' : 'Started. Follow it on the Deployments page.'}${item.message ? ` ${item.message}` : ''}`}
        </Outcome>
      )}
      {item.state === 'declined' && <Outcome kind="info">Declined. Nothing was changed.</Outcome>}
      {item.state === 'refused' && <Outcome kind="warning">{`${item.message ?? 'Not done.'} Nothing was changed.`}</Outcome>}
      {item.state === 'unknown' && <Outcome kind="warning">{item.message}</Outcome>}
      {item.state === 'error' && (
        <InlineNotification kind="error" title="Not done" subtitle={item.message} hideCloseButton lowContrast />
      )}
    </section>
  );
}
