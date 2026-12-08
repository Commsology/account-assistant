import { ThemeProvider } from './state/theme';
import { SessionProvider, useSession } from './state/session';
import AppShell from './components/AppShell';
import { NotificationsProvider } from './state/notifications';
import SignIn from './components/SignIn';

function Screen() {
  const { status, models } = useSession();
  return status === 'ready' && models.length > 0 ? <AppShell /> : <SignIn />;
}

export default function App() {
  return (
    <ThemeProvider>
      <div className="app-theme">
        <SessionProvider>
          <NotificationsProvider>
            <Screen />
          </NotificationsProvider>
        </SessionProvider>
      </div>
    </ThemeProvider>
  );
}
