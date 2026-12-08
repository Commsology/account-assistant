import { useEffect, useState } from 'react';
import PageHeading from './PageHeading';
import DiscountNote from './DiscountNote';
import { Download } from '@carbon/icons-react';
import { Button, InlineLoading, InlineNotification, Select, SelectItem, Tab, TabList, TabPanel, TabPanels, Tabs, TextArea } from '@carbon/react';
import { addComment, ApiError, downloadDocument, getComments, getDocument, type DeploymentComment, type DocumentRef } from '../api/client';

/** What identifies the document, so the page is fetched again only when it changes. */
const docKey = (doc: DocumentRef): string => (doc.kind === 'local' ? doc.files.html : `${doc.deploymentId}/${doc.kind}/${doc.version}`);

/** Below Carbon's medium breakpoint (672px) the document and its comments are tabs, not side by side. */
const PHONE = '(max-width: 671.98px)';

function usePhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

/**
 * A document (a design or an as-built record from the shared service, or a record the app wrote in this conversation) in a frame that cannot run scripts.
 * The page is fetched with the user's key, because a plain link could not carry it.
 */
export default function DocumentView({ doc, onBack, parent = 'Deployments' }: { doc: DocumentRef & { title: string }; onBack: () => void; parent?: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setHtml(null);
    setError('');
    getDocument(doc).then(
      (h) => live && setHtml(h),
      (e: unknown) => live && setError(e instanceof ApiError ? e.message : 'Could not load the document.'),
    );
    return () => {
      live = false;
    };
  }, [docKey(doc)]);

  const phone = usePhone();
  const [downloadError, setDownloadError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const download = (format: 'word' | 'diagram') => {
    if (downloading) return;
    setDownloadError('');
    setDownloading(true);
    downloadDocument(doc, format)
      .catch((e: unknown) => setDownloadError(e instanceof ApiError ? e.message : 'Could not download the file.'))
      .finally(() => setDownloading(false));
  };

  const frame = <iframe className="document__frame" title={doc.title} sandbox="" srcDoc={html ?? ''} />;
  const comments = doc.kind === 'sdd' && doc.version !== undefined ? <CommentPanel deploymentId={doc.deploymentId} version={doc.version} /> : null;

  return (
    <section className="page document" aria-label={doc.title}>
      <PageHeading title={doc.title} breadcrumbs={[{ label: parent, onClick: onBack }]} />
      <div className="document__toolbar">
        <Button kind="tertiary" size="sm" renderIcon={Download} disabled={downloading} onClick={() => download('word')}>
          Download Word
        </Button>
        <Button kind="tertiary" size="sm" renderIcon={Download} disabled={downloading} onClick={() => download('diagram')}>
          Download diagram ({doc.kind === 'local' ? '.drawio' : '.drawio.svg'})
        </Button>
      </div>
      {downloadError && <InlineNotification kind="error" title="Download" subtitle={downloadError} hideCloseButton lowContrast />}
      {error && <InlineNotification kind="error" title="Document" subtitle={error} hideCloseButton lowContrast />}
      {!error && html === null && <InlineLoading description="Loading…" />}
      {doc.kind !== 'local' && <DiscountNote deploymentId={doc.deploymentId} />}
      {phone && comments ? (
        <Tabs>
          <TabList aria-label="Document views">
            <Tab>Document</Tab>
            <Tab>Comments</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>{html !== null && frame}</TabPanel>
            <TabPanel>{html !== null && comments}</TabPanel>
          </TabPanels>
        </Tabs>
      ) : (
        <div className="document__body">
          {html !== null && frame}
          {html !== null && comments}
        </div>
      )}
    </section>
  );
}

const MAX_COMMENT = 1000;
const CAN_COMMENT = ['validating', 'validated', 'validation_failed'];

/** Comments on a design: the ones on this version first, then a form to add one. All text is shown as text. */
function CommentPanel({ deploymentId, version }: { deploymentId: string; version: number }) {
  const [sections, setSections] = useState<string[]>([]);
  const [comments, setComments] = useState<DeploymentComment[]>([]);
  const [section, setSection] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [state, setState] = useState('');

  useEffect(() => {
    let live = true;
    setError('');
    getComments(deploymentId, version).then(
      (r) => {
        if (!live) return;
        setSections(r.sections);
        setComments(r.comments);
        setState(r.state ?? '');
        setLoaded(true);
        setSection((cur) => (r.sections.includes(cur) ? cur : (r.sections[0] ?? '')));
      },
      (e: unknown) => live && setError(e instanceof ApiError ? e.message : 'Could not load the comments.'),
    );
    return () => {
      live = false;
    };
  }, [deploymentId, version]);

  const submit = () => {
    setBusy(true);
    setError('');
    addComment(deploymentId, version, { section, text }).then(
      (c) => {
        setComments((all) => [...all, c]);
        setText('');
        setBusy(false);
      },
      (e: unknown) => {
        setError(e instanceof ApiError ? e.message : 'Could not add the comment.');
        setBusy(false);
      },
    );
  };

  const ordered = [...comments.filter((c) => c.sdd_version === version), ...comments.filter((c) => c.sdd_version !== version)];
  const valid = text.trim().length > 0 && text.length <= MAX_COMMENT && section !== '';

  return (
    <aside className="document__comments" aria-label="Comments">
      <h2>Comments</h2>
      {error && <InlineNotification kind="error" title="Comments" subtitle={error} hideCloseButton lowContrast />}
      {!loaded && !error && <InlineLoading description="Loading…" />}
      {loaded && ordered.length === 0 && <p>No comments yet.</p>}
      <ul>
        {ordered.map((c) => (
          <li key={c.id}>
            <strong>
              {c.section} (version {c.sdd_version})
            </strong>
            <p>{c.text}</p>
            <p>{c.status === 'answered' ? (c.answered ? `Answered by version ${c.answered.version}: ${c.answered.reply}` : 'Answered') : c.status === 'closed' ? (c.closed?.reason ?? 'Closed') : 'Open'}</p>
          </li>
        ))}
      </ul>
      {loaded && !CAN_COMMENT.includes(state) && <p>Comments can be added while the design can still change: before the deployment is approved.</p>}
      {CAN_COMMENT.includes(state) && (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !busy) submit();
        }}
      >
        <Select id="comment-section" labelText="Section" value={section} onChange={(e) => setSection(e.target.value)}>
          {sections.map((s) => (
            <SelectItem key={s} value={s} text={s} />
          ))}
        </Select>
        <TextArea id="comment-text" labelText="Comment" value={text} maxCount={MAX_COMMENT} enableCounter onChange={(e) => setText(e.target.value)} />
        <Button type="submit" kind="primary" size="sm" disabled={!valid || busy}>
          Add comment
        </Button>
      </form>
      )}
    </aside>
  );
}
