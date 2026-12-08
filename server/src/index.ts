import { createApp } from './app.js';
import { logger, setLogSink } from './logger.js';
import { logShipperFromEnv } from './logShipper.js';
import type { Corpus } from './corpus/service.js';
import type { DeployService } from './deploy/service.js';
import type { Store } from './store/types.js';
import { startStepper } from './deploy/cluster/stepper.js';

const port = Number(process.env.PORT ?? 8080);

// The app sends its own log lines to Cloud Logs (no account-wide log route). Without settings, stdout only.
const shipper = logShipperFromEnv(process.env, { warn: (m) => logger.warn(m) });
if (shipper) {
  setLogSink(shipper.send);
  // Code Engine stops a copy with SIGTERM: send what is queued, but wait at most 3 seconds.
  process.once('SIGTERM', () => {
    const cap = new Promise<void>((resolve) => setTimeout(resolve, 3000).unref());
    void Promise.race([shipper.flush(), cap]).finally(() => process.exit(0));
  });
}

const app = createApp();
// Load the saved corpus and start the background refresh. A broken curated file stops the start.
(app.locals.corpus as Corpus).ready().catch((e: unknown) => {
  logger.error('corpus failed to start', { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});

app.listen(port, () => {
  logger.info('server listening', { port });
  const deploy = app.locals.deploy as DeployService;
  if (deploy.configured()) startStepper(deploy, app.locals.store as Store);
});
