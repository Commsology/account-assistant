import { Button, InlineLoading, InlineNotification, Stack } from '@carbon/react';
import { useSession } from '../state/session';

const NO_MODEL = 'No model key found. Set ANTHROPIC_API_KEY, OPENROUTER_API_KEY or BOB_API_KEY, then restart aa.';

/*
 * Shown instead of a sign-in form. The page never asks for a key: the app on this laptop reads them from its own
 * environment, so all this screen can do is say that it is starting or what is missing.
 */
export default function SignIn() {
  const { status, error, models, retry } = useSession();
  const missing = status === 'ready' && models.length === 0;
  return (
    <main className="signin">
      <div className="signin__form">
        <Stack gap={6}>
          <h1 className="signin__title">
            IBM Cloud <strong>Account Assistant</strong>
          </h1>
          {status === 'loading' && <InlineLoading description="Starting" />}
          {status === 'error' && (
            <>
              <InlineNotification kind="error" title="Could not start" subtitle={error ?? ''} hideCloseButton lowContrast />
              <Button type="button" onClick={retry}>
                Try again
              </Button>
            </>
          )}
          {missing && <InlineNotification kind="error" title="Key missing" subtitle={NO_MODEL} hideCloseButton lowContrast />}
        </Stack>
      </div>
    </main>
  );
}
