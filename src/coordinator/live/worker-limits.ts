import type { Runtime } from '../../runtime/ports.js';
import type { InvocationContext } from '../../runtime/invocation-context.js';

const CURATE_MAX_WORKERS = 1;

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseMaxWorkers(raw: string | undefined): number {
  // Unset and -1 both leave admission to the host-pressure policy.
  return parsePositiveInt(raw, Number.POSITIVE_INFINITY);
}

export function getMaxWorkers(env: Pick<Runtime['env'], 'get'>): number {
  return parseMaxWorkers(env.get('CORAL_MAX_WORKERS'));
}

/** IPC narrows the operator to the target project before invoking the launch service. */
export function operatorWorkerLimit({ principal, coralEnv }: InvocationContext): number | undefined {
  if (principal.subject !== 'operator' || principal.transport !== 'ipc') return undefined;
  return parseMaxWorkers(coralEnv.CORAL_MAX_WORKERS);
}

export function getDiscussMaxWorkers(env: Pick<Runtime['env'], 'get'>): number {
  return Math.min(Math.max(parsePositiveInt(env.get('CORAL_DISCUSS_MAX_WORKERS'), 5), 1), 10);
}

export function getActiveLimit(pool: 'default' | 'discuss' | 'curate', env: Pick<Runtime['env'], 'get'>): number {
  if (pool === 'discuss') {
    return getDiscussMaxWorkers(env);
  }
  if (pool === 'curate') {
    return CURATE_MAX_WORKERS;
  }
  return getMaxWorkers(env);
}
