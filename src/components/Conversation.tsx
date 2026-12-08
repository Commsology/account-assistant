import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button, InlineNotification, InlineLoading, TextArea, Tile } from '@carbon/react';
import { Send, StopFilled } from '@carbon/icons-react';
import { ApiError, downloadDiagram, downloadReport, postChat, type DocumentRef } from '../api/client';
import { parseSse } from '../../server/src/model/sse-parse';
import { useSession } from '../state/session';
import { CUT_OFF_MESSAGE, addError, addUserMessage, applyEvent, stopTask, type Item } from '../state/tasks';
import AuditTiles from './AuditTiles';
import ApprovalCard from './ApprovalCard';
import CommandCard from './CommandCard';
import LicenceCard from './LicenceCard';
import ToolActivity from './ToolActivity';
import { EXAMPLE_QUESTIONS } from './examples';
import ExampleQuestion from './ExampleQuestion';
import { formatUsd, getSpendLimit } from './spendLimit';

const DOC_LABEL = { sdd: 'the design', 'as-built': 'the as-built record' } as const;
const LOCAL_DOC_LABEL = { 'as-is': 'the as-is record', design: 'the design' } as const;

type Props = {
  onOpenDocument?: (doc: DocumentRef & { title: string }) => void;
  /** A question to put in the input (not send). A new `n` means a new request. */
  prefill?: { text: string; n: number } | null;
  /** Called once the prefill is in the input, so it is not put there again. */
  onPrefillUsed?: () => void;
};

export default function Conversation({ onOpenDocument, prefill, onPrefillUsed }: Props) {
  const { activeTask, patchTask, claude } = useSession();
  const [draft, setDraft] = useState('');
  const [limitMessage, setLimitMessage] = useState('');
  const controllers = useRef(new Map<string, AbortController>());
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const map = controllers.current;
    return () => map.forEach((c) => c.abort());
  }, []);

  // The warning belongs to the task it was shown for.
  const taskId = activeTask?.id;
  useEffect(() => setLimitMessage(''), [taskId]);

  useEffect(() => {
    if (!prefill) return;
    setDraft(prefill.text);
    onPrefillUsed?.();
  }, [prefill, onPrefillUsed]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [activeTask?.items]);

  if (!activeTask) return null;
  const task = activeTask;
  const answeredBy = claude.choices.find((c) => c.id === task.answeredBy)?.label;

  // Only a finished answer is announced; text still streaming in is not.
  const lastAssistant = [...task.items].reverse().find((item) => item.kind === 'assistant');
  const announcement = !task.busy && lastAssistant?.kind === 'assistant' ? lastAssistant.text : '';

  async function send() {
    const message = draft.trim();
    if (!message || task.busy) return;
    await ask(message);
  }

  /** `retry`: the question Bob refused for its licence, asked again once after Accept (issue 207). */
  async function ask(message: string, retry = false) {
    if (task.busy) return;
    // Bob has no dollar cost, so it is never limited.
    const limit = getSpendLimit();
    if (task.model !== 'bob' && task.costUsd >= limit) {
      setLimitMessage(`This conversation has reached its spending limit of ${formatUsd(limit)}. Start a new task, or raise the limit on the Settings page.`);
      return;
    }
    setLimitMessage('');
    if (!retry) setDraft('');
    const id = task.id;
    const history = task.history;
    const ac = new AbortController();
    controllers.current.set(id, ac);
    // The refused question is already on the page; asking it again only opens a new turn.
    patchTask(id, (t) => (retry ? { ...t, busy: true, progress: '' } : addUserMessage(t, message)));
    try {
      const body = await postChat({ history, message, model: task.model, ...(task.claudeModel && { claude_model: task.claudeModel }), conversation_id: id, ...(task.model !== 'bob' && { spend_limit_usd: limit, spent_usd: task.costUsd }) }, ac.signal);
      for await (const e of parseSse(body)) patchTask(id, (t) => applyEvent(t, e, { retry }));
      // A stream that ends while the turn is still open was dropped (no `done`, no `error`).
      patchTask(id, (t) => (t.busy ? addError(stopTask(t), CUT_OFF_MESSAGE) : t));
    } catch (err) {
      if (ac.signal.aborted) {
        patchTask(id, stopTask);
      } else {
        const text = err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
        patchTask(id, (t) => addError(stopTask(t), text));
      }
    } finally {
      controllers.current.delete(id);
    }
  }

  function stop() {
    controllers.current.get(task.id)?.abort();
  }

  function renderItem(item: Item, i: number) {
    switch (item.kind) {
      case 'user':
        return (
          <div key={i} className="msg msg--user">
            {item.text}
          </div>
        );
      case 'assistant':
        return (
          <div key={i} className="msg msg--assistant">
            <Markdown
              remarkPlugins={[remarkGfm]}
              components={{
                // Images would load attacker-chosen URLs; show the alt text only.
                img: ({ alt }) => <span>{alt}</span>,
                a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
              }}
            >{item.text}</Markdown>
          </div>
        );
      case 'cost':
        return (
          <p key={i} className="conversation__cost">
            This answer: {item.bobcoins !== undefined ? `${item.bobcoins.toFixed(3)} Bobcoins` : `$${(item.costUsd ?? 0).toFixed(2)}`}
          </p>
        );
      case 'tool':
        return <ToolActivity key={item.callId} item={item} />;
      case 'proposal':
        return <ApprovalCard key={item.proposal.id} item={item} taskId={task.id} onOpenDocument={onOpenDocument} />;
      case 'command':
        return <CommandCard key={item.card.id} item={item} taskId={task.id} />;
      case 'licence':
        return <LicenceCard key={item.card.id} item={item} taskId={task.id} busy={task.busy} onAccepted={(q) => void ask(q, true)} />;
      case 'document':
        return (
          <div key={i} className="msg msg--document">
            <Button
              kind="tertiary"
              size="sm"
              onClick={() => onOpenDocument?.({ deploymentId: item.deploymentId, kind: item.docKind, version: item.version, title: item.title })}
            >
              Open {DOC_LABEL[item.docKind]} (version {item.version})
            </Button>
          </div>
        );
      case 'local_document':
        return (
          <div key={i} className="msg msg--document">
            <Button kind="tertiary" size="sm" onClick={() => onOpenDocument?.({ kind: 'local', docKind: item.docKind, files: item.files, title: item.title })}>
              Open {LOCAL_DOC_LABEL[item.docKind]}
            </Button>
          </div>
        );
      case 'audit':
        return (
          <AuditTiles
            key={i}
            summary={item.summary}
            onDownload={() => downloadReport(item.result)}
            onDownloadDiagram={(kind) => downloadDiagram(item.result, kind)}
          />
        );
      case 'error':
        return (
          <InlineNotification
            key={i}
            kind="error"
            title="Error"
            subtitle={item.recoverable ? `${item.message} You can try again.` : item.message}
            hideCloseButton
            lowContrast
          />
        );
    }
  }

  return (
    <section className="conversation" aria-label="Conversation">
      <h1 className="cds--visually-hidden">Conversation</h1>
      <div className="cds--visually-hidden conversation__announce" aria-live="polite">{announcement}</div>
      <div className="conversation__scroll">
        {task.items.length === 0 && (
          <Tile className="conversation__empty">
            <p>Ask about this IBM Cloud account. Try one of these:</p>
            <div className="conversation__chips">
              {EXAMPLE_QUESTIONS.slice(0, 3).map((q) => (
                <ExampleQuestion key={q} question={q} onPick={setDraft} />
              ))}
            </div>
          </Tile>
        )}
        {task.items.map(renderItem)}
        {task.busy && <InlineLoading description={task.progress || 'Working…'} />}
        <div ref={endRef} />
      </div>
      <div className="conversation__footer">
        {task.costUsd > 0 && (
          <p className="conversation__cost">Estimated model cost: ${task.costUsd.toFixed(2)}{answeredBy && ` (${answeredBy})`}</p>
        )}
        {task.bobcoins > 0 && (
          <p className="conversation__cost">Estimated model cost: {task.bobcoins.toFixed(3)} Bobcoins</p>
        )}
        {limitMessage && <InlineNotification kind="warning" title="Spending limit" subtitle={limitMessage} hideCloseButton lowContrast />}
        <div className="conversation__input">
          <TextArea
            id="ask"
            labelText="Ask about this account"
            hideLabel
            placeholder="Ask about this account…"
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {task.busy ? (
            <Button kind="danger--tertiary" renderIcon={StopFilled} onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button renderIcon={Send} disabled={!draft.trim()} onClick={send}>
              Send
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
