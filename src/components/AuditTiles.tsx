import { useState } from 'react';
import { Button, InlineNotification, Tag, Tile } from '@carbon/react';
import { Download, WarningAlt } from '@carbon/icons-react';
import type { AuditSummary } from '../../server/src/audit/types';

type Props = { summary: AuditSummary; onDownload: () => Promise<void>; onDownloadDiagram?: (kind: 'docx' | 'drawio') => Promise<void> };

export default function AuditTiles({ summary, onDownload, onDownloadDiagram }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download(run: () => Promise<void> = onDownload) {
    setError(null);
    setBusy(true);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The report could not be downloaded.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="audit" aria-label="Audit summary">
      <h3 className="audit__headline">{summary.headline}</h3>
      <div className="audit__tiles">
        {summary.tiles.map((t) => (
          <Tile key={t.label} className="audit__tile" data-testid="audit-tile">
            <div className="audit__value">{t.value === 'not checked' ? <Tag type="red">{t.value}</Tag> : t.value}</div>
            <div className="audit__label">{t.label}</div>
            {t.status === 'not checked' && t.notChecked > 0 && (
              <div className="audit__partial">
                <WarningAlt size={16} aria-hidden="true" />{' '}
                {t.notChecked} {t.notChecked === 1 ? 'scope' : 'scopes'} behind this figure not checked
              </div>
            )}
            <div className="audit__source">{t.source}</div>
          </Tile>
        ))}
      </div>
      {/* The fixed "every figure checked" note is only true when nothing in the audit was unchecked. */}
      <p className="audit__note">
        {summary.unchecked.length === 0
          ? 'Every figure checked against the IBM Cloud API'
          : 'Some figures could not be checked — see below'}
      </p>
      {summary.unchecked.length > 0 && (
        <div className="audit__unchecked">
          <strong>
            <WarningAlt size={16} aria-hidden="true" /> Not checked
          </strong>
          <ul>
            {summary.unchecked.map((u) => (
              <li key={`${u.scope}|${u.reason}`}>
                {u.scope}: {u.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <InlineNotification kind="error" title="Download failed" subtitle={error} hideCloseButton lowContrast />}
      <div className="audit__downloads">
        <Button renderIcon={Download} disabled={busy} onClick={() => download()}>
          Download full report
        </Button>
        {onDownloadDiagram && (
          <>
            <Button kind="tertiary" renderIcon={Download} disabled={busy} onClick={() => download(() => onDownloadDiagram('docx'))}>
              Account diagram (Word)
            </Button>
            <Button kind="tertiary" renderIcon={Download} disabled={busy} onClick={() => download(() => onDownloadDiagram('drawio'))}>
              Account diagram (draw.io)
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
