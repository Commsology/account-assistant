import { logger } from '../../logger.js';
import type { Store } from '../../store/types.js';
import type { DeployService } from '../service.js';
import { upgradeDeployment } from '../types.js';
import { stepCustom } from '../custom/steps.js';
import { stepCluster } from './steps.js';

export interface StepperOptions {
  everyMs?: number;
  setTimer?: typeof setInterval;
  clearTimer?: typeof clearInterval;
}

/** Moves ROVS cluster and custom builds and removals on while the user is away. Logs ids and states only. */
export function startStepper(service: DeployService, store: Store, opts: StepperOptions = {}): { stop(): void } {
  const setTimer = opts.setTimer ?? setInterval;
  const clearTimer = opts.clearTimer ?? clearInterval;
  let running = false;

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const all = (await store.listAllDeployments()).map(upgradeDeployment);
      for (const d of all) {
        const cluster = d.engine === 'cluster' && (d.state === 'deploying' || d.state === 'removing');
        const custom = d.engine === 'custom' && (d.state === 'deploying' || d.state === 'removing');
        if (!cluster && !custom) continue;
        const kind = cluster ? 'cluster' : 'custom';
        try {
          const after = await (cluster ? stepCluster : stepCustom)(service, d.iam_id, d.id);
          logger.info(`${kind} step`, { id: d.id, before: d.state, after: after.state });
        } catch {
          // The message might hold user data, so only the id is logged.
          logger.error(`${kind} step failed`, { id: d.id, before: d.state });
        }
      }
    } catch {
      logger.error('cluster stepper could not list deployments');
    } finally {
      running = false;
    }
  }

  const timer = setTimer(() => void tick(), opts.everyMs ?? 120000);
  return { stop: () => clearTimer(timer) };
}
