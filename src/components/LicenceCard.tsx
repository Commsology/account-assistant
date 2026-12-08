import { Button, InlineLoading, InlineNotification } from '@carbon/react';
import { ApiError, decideLicence } from '../api/client';
import { useSession } from '../state/session';
import { patchLicence, type LicenceItem } from '../state/tasks';

type Props = {
  item: LicenceItem;
  taskId: string;
  /** A question is running in this task: no decision until it ends, so Accept cannot start a second turn beside it. */
  busy: boolean;
  /** Asks the refused question again, once, after the licence was accepted. */
  onAccepted: (question: string) => void;
};

/** Bob's licence (issue 207): the paths to read, and the user's Accept or Decline. Nothing is accepted without the click. */
export default function LicenceCard({ item, taskId, busy, onAccepted }: Props) {
  const { patchTask } = useSession();
  const id = item.card.id;
  const decided = (item.state !== 'pending' && item.state !== 'error') || busy;

  async function decide(decision: 'accept' | 'decline') {
    patchTask(taskId, (t) => patchLicence(t, id, { state: 'deciding', message: undefined }));
    try {
      const r = await decideLicence(item.token, decision);
      if (!r.ok) {
        patchTask(taskId, (t) => patchLicence(t, id, { state: 'error', message: r.reason }));
        return;
      }
      if ('declined' in r) {
        patchTask(taskId, (t) => patchLicence(t, id, { state: 'declined', message: r.message }));
        return;
      }
      patchTask(taskId, (t) => patchLicence(t, id, { state: 'accepted' }));
      onAccepted(item.question);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'The licence decision did not reach the app. Nothing was accepted.';
      patchTask(taskId, (t) => patchLicence(t, id, { state: 'error', message }));
    }
  }

  return (
    <section className="approval" aria-label="Bob licence">
      <h3 className="approval__title">Bob needs its licence accepted</h3>
      <p>IBM Bob will not answer until you accept the IBM licence agreement. Read the licence files on this laptop:</p>
      <ul aria-label="Licence files">
        {item.card.files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
      </ul>
      {item.card.files.length === 0 && <p>The app could not read the file paths. Run bob --show-license in a terminal to see them.</p>}
      <p>This accepts the licence for Bob on this laptop. It approves no change to your account.</p>
      <div className="approval__buttons">
        <Button size="sm" disabled={decided} onClick={() => void decide('accept')}>
          Accept
        </Button>
        <Button size="sm" kind="secondary" disabled={decided} onClick={() => void decide('decline')}>
          Decline
        </Button>
      </div>
      {item.state === 'deciding' && <InlineLoading description="Sending your decision…" />}
      {item.state === 'accepted' && <p className="approval__result">Licence accepted. The app asked your question again.</p>}
      {item.state === 'declined' && <InlineNotification kind="info" title="Not accepted" subtitle={item.message} hideCloseButton lowContrast />}
      {item.state === 'error' && <InlineNotification kind="error" title="Not accepted" subtitle={item.message} hideCloseButton lowContrast />}
    </section>
  );
}
