import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { getSession, type ClaudeChoices, type Identity, type ModelId } from '../api/client';
import { emptyTask, type Task } from './tasks';

type SessionValue = {
  /** `loading` until the app answers; `ready` once it has; `error` when it could not say who is signed in. */
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  /** The models that have a key in the app's own configuration. */
  models: ModelId[];
  /** The model a new task will use. */
  model: ModelId;
  /** The Claude models on offer and the one a new Claude task will use. */
  claude: ClaudeChoices & { current: string };
  identity: Identity | null;
  accountName: string | null;
  /** Who the agent's commands run as, by name: the read-only identity (issue 218). */
  readAs: string | null;
  tasks: Task[];
  activeTask: Task | null;
  /** Makes `model` current and starts a new task on it. */
  switchModel(model: ModelId): void;
  /** Makes Claude current, with this Claude model, and starts a new task on it. */
  switchClaudeModel(id: string): void;
  newTask(): void;
  selectTask(id: string): void;
  patchTask(id: string, update: (t: Task) => Task): void;
  retry(): void;
};

const SessionContext = createContext<SessionValue | null>(null);

/** The page holds no keys. The identity and the model list come from the app; tasks live in React state only. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionValue['status']>('loading');
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<ModelId[]>([]);
  const [model, setModel] = useState<ModelId>('claude');
  const [claudeChoices, setClaudeChoices] = useState<ClaudeChoices>({ default: '', choices: [] });
  const [claudeCurrent, setClaudeCurrent] = useState('');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [accountName, setAccountName] = useState<string | null>(null);
  const [readAs, setReadAs] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const startTask = useCallback((m: ModelId, claudeModel?: string) => {
    const task = emptyTask(m, undefined, m === 'claude' ? claudeModel : undefined);
    setTasks((ts) => [...ts, task]);
    setActiveId(task.id);
  }, []);

  useEffect(() => {
    let live = true;
    setStatus('loading');
    getSession().then(
      (s) => {
        if (!live) return;
        const first = s.models.includes('claude') ? 'claude' : s.models[0];
        setIdentity(s.identity);
        setAccountName(s.accountName);
        setReadAs(s.read_identity ? s.read_identity.name || s.read_identity.iam_id || s.read_identity.key : null);
        setModels(s.models);
        setClaudeChoices(s.claude);
        setClaudeCurrent(s.claude.default);
        setError(null);
        setStatus('ready');
        if (first) {
          const task = emptyTask(first, undefined, first === 'claude' ? s.claude.default : undefined);
          setModel(first);
          setTasks((ts) => (ts.length > 0 ? ts : [task]));
          setActiveId((id) => id ?? task.id);
        }
      },
      (e: unknown) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : 'The app could not start.');
        setStatus('error');
      },
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const newTask = useCallback(() => startTask(model, claudeCurrent), [startTask, model, claudeCurrent]);

  const switchModel = useCallback(
    (m: ModelId) => {
      setModel(m);
      startTask(m, claudeCurrent);
    },
    [startTask, claudeCurrent],
  );

  const switchClaudeModel = useCallback(
    (id: string) => {
      setModel('claude');
      setClaudeCurrent(id);
      startTask('claude', id);
    },
    [startTask],
  );

  const patchTask = useCallback((id: string, update: (t: Task) => Task) => {
    setTasks((ts) => ts.map((t) => (t.id === id ? update(t) : t)));
  }, []);

  const value = useMemo<SessionValue>(
    () => ({
      status,
      error,
      models,
      model,
      claude: { ...claudeChoices, current: claudeCurrent },
      identity,
      accountName,
      readAs,
      tasks,
      activeTask: tasks.find((t) => t.id === activeId) ?? null,
      switchModel,
      switchClaudeModel,
      newTask,
      selectTask: setActiveId,
      patchTask,
      retry: () => setAttempt((n) => n + 1),
    }),
    [status, error, models, model, claudeChoices, claudeCurrent, identity, accountName, readAs, tasks, activeId, switchModel, switchClaudeModel, newTask, patchTask],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession must be used inside SessionProvider');
  return v;
}
