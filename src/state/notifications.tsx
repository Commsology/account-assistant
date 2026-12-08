import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { ToastNotification } from '@carbon/react';

type Toast = { id: string; kind: 'success' | 'info'; title: string };
type Notify = (toast: Toast) => void;

const NotifyContext = createContext<Notify>(() => {});

/** The one place a toast is shown. A toast with the same `id` replaces the one on screen. */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const notify = useCallback<Notify>((toast) => setToasts((all) => [...all.filter((t) => t.id !== toast.id), toast]), []);
  const dismiss = (id: string) => setToasts((all) => all.filter((t) => t.id !== id));
  const value = useMemo(() => notify, [notify]);

  return (
    <NotifyContext.Provider value={value}>
      {children}
      <div className="toasts">
        {toasts.map((t) => (
          <ToastNotification key={t.id} kind={t.kind} title={t.title} timeout={5000} lowContrast onClose={() => { dismiss(t.id); return false; }} onCloseButtonClick={() => dismiss(t.id)} />
        ))}
      </div>
    </NotifyContext.Provider>
  );
}

export const useNotify = () => useContext(NotifyContext);
