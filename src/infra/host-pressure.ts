import { gracefulKill } from './process-supervision.js';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import type { ChildProcessLike, TimePort, TimerHandle } from './port-types.js';

export type HostPressure =
  | Readonly<{ kind: 'calm' }>
  | Readonly<{ kind: 'pressured'; signal: 'memory' | 'io'; reading: string }>
  | Readonly<{ kind: 'unobservable'; reason: string }>;

export const HOST_PRESSURE_MODE_ENV = 'CORAL_HOST_PRESSURE';
export const HOST_PRESSURE_IO_THRESHOLD_ENV = 'CORAL_HOST_PRESSURE_IO_THRESHOLD';

export type HostPressurePolicy =
  | Readonly<{ kind: 'ignore' }>
  | Readonly<{ kind: 'observe'; ioThreshold: number; ioThresholdSource: 'default' | 'configured' | 'invalid' }>;

const MEMORY_FULL_AVG10_THRESHOLD = 10;
const MAC_MEMORY_LEVEL_THRESHOLD = 2;
const DEFAULT_IO_FULL_AVG10_THRESHOLD = 10;

type PressureReading =
  | Readonly<{ kind: 'psi'; signal: 'memory' | 'io'; value: number; reading: string }>
  | Readonly<{ kind: 'mac-memory'; value: number }>
  | Extract<HostPressure, { kind: 'unobservable' }>;

export type HostPressureObservation = readonly PressureReading[];

export function parseHostPressurePolicy(env: Readonly<Record<string, string | undefined>>): HostPressurePolicy {
  if (env[HOST_PRESSURE_MODE_ENV] === 'ignore') return { kind: 'ignore' };
  const raw = env[HOST_PRESSURE_IO_THRESHOLD_ENV];
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0 && value <= 100) {
    return { kind: 'observe', ioThreshold: value, ioThresholdSource: 'configured' };
  }
  return {
    kind: 'observe',
    ioThreshold: DEFAULT_IO_FULL_AVG10_THRESHOLD,
    ioThresholdSource: raw === undefined ? 'default' : 'invalid',
  };
}

export function parsePsi(signal: 'memory' | 'io', text: string | null): PressureReading {
  const lines = text?.split('\n').filter((line) => /^full\s/.test(line)) ?? [];
  const match =
    lines.length === 1
      ? /^full\s+avg10=(\d+(?:\.\d+)?)\s+avg60=\d+(?:\.\d+)?\s+avg300=\d+(?:\.\d+)?\s+total=\d+\s*$/.exec(lines[0])
      : null;
  if (match === null || Number(match[1]) > 100)
    return { kind: 'unobservable', reason: `${signal} PSI missing or malformed` };
  return { kind: 'psi', signal, value: Number(match[1]), reading: `full avg10=${match[1]}` };
}

export function parseMacPressure(text: string | null): PressureReading {
  if (text === null || !/^\d+$/.test(text.trim()))
    return { kind: 'unobservable', reason: 'memory sysctl missing or malformed' };
  const level = Number(text.trim());
  if (!Number.isSafeInteger(level)) return { kind: 'unobservable', reason: 'memory sysctl malformed' };
  return { kind: 'mac-memory', value: level };
}

export function assessHostPressure(
  observation: HostPressureObservation,
  policy: HostPressurePolicy,
): { status: HostPressure; holdReason?: string } {
  if (policy.kind === 'ignore') return { status: { kind: 'unobservable', reason: 'ignored' } };
  const unavailable: string[] = [];
  for (const sample of observation) {
    if (sample.kind === 'unobservable') {
      unavailable.push(sample.reason);
      continue;
    }
    const signal = sample.kind === 'psi' ? sample.signal : 'memory';
    const threshold =
      sample.kind === 'mac-memory'
        ? MAC_MEMORY_LEVEL_THRESHOLD
        : signal === 'io'
          ? policy.ioThreshold
          : MEMORY_FULL_AVG10_THRESHOLD;
    if (sample.value < threshold) continue;
    const reading = sample.kind === 'psi' ? sample.reading : `level=${sample.value}`;
    const source =
      signal === 'io' && policy.ioThresholdSource === 'configured' ? HOST_PRESSURE_IO_THRESHOLD_ENV : 'default';
    const fallback =
      policy.ioThresholdSource === 'invalid'
        ? ` (invalid ${HOST_PRESSURE_IO_THRESHOLD_ENV}, using ${policy.ioThreshold}% for I/O)`
        : '';
    return {
      status: { kind: 'pressured', signal, reading },
      holdReason: `host ${signal === 'io' ? 'I/O' : 'memory'} pressure ${reading} ≥ ${threshold} (${source})${fallback}`,
    };
  }
  return {
    status: unavailable.length > 0 ? { kind: 'unobservable', reason: unavailable.join('; ') } : { kind: 'calm' },
  };
}

function unavailablePressure(reason: string): HostPressureObservation {
  return [{ kind: 'unobservable', reason }];
}

export interface HostPressureMonitor {
  read(): HostPressureObservation;
  refresh(): Promise<void>;
  stop(): Promise<void>;
}

const PRESSURE_FRESHNESS_MS = 10_000;
const PRESSURE_PROBE_TIMEOUT_MS = 1_000;

async function observeHostPressure(
  platform: NodeJS.Platform,
  signal: AbortSignal,
  accept: (reading: HostPressureObservation) => void,
  time: Pick<TimePort, 'setTimeout' | 'clearTimeout'>,
): Promise<HostPressureObservation> {
  if (platform === 'linux') {
    const readings: PressureReading[] = [
      { kind: 'unobservable', reason: 'memory PSI pending' },
      { kind: 'unobservable', reason: 'io PSI pending' },
    ];
    await Promise.all(
      (['memory', 'io'] as const).map(async (resource, index) => {
        const text = await readFile(`/proc/pressure/${resource}`, { encoding: 'utf-8', signal }).catch(() => null);
        readings[index] = parsePsi(resource, text);
        accept([...readings]);
      }),
    );
    return readings;
  }
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      let reading: PressureReading = { kind: 'unobservable', reason: 'memory sysctl unavailable' };
      let terminating = false;
      const child = execFile(
        '/usr/sbin/sysctl',
        ['-n', 'kern.memorystatus_vm_pressure_level'],
        { encoding: 'utf-8', maxBuffer: 1024 },
        (error, stdout) => {
          if (error === null) reading = parseMacPressure(stdout);
        },
      );
      const terminate = (): void => {
        if (terminating || child.exitCode !== null || child.signalCode !== null) return;
        terminating = true;
        void gracefulKill(child as ChildProcessLike, { time }, () =>
          child.exitCode === null && child.signalCode === null ? 'alive' : 'absent',
        );
      };
      child.on('close', () => {
        signal.removeEventListener('abort', terminate);
        resolve([reading]);
      });
      signal.addEventListener('abort', terminate, { once: true });
      if (signal.aborted) terminate();
    });
  }
  return unavailablePressure(`unsupported platform: ${platform}`);
}

export function createHostPressureMonitor(
  platform: NodeJS.Platform,
  time: Pick<TimePort, 'monotonicNow' | 'setTimeout' | 'clearTimeout'>,
): HostPressureMonitor {
  let observation = unavailablePressure('not sampled');
  let observedAt: number | null = null;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let observationTask: Promise<void> | null = null;
  let controller: AbortController | null = null;
  let deadline: TimerHandle | null = null;
  let finishRefresh: (() => void) | null = null;

  return {
    read: () => {
      if (stopped) return unavailablePressure('pressure monitor stopped');
      if (observedAt === null) return observation;
      if (Number(time.monotonicNow()) - observedAt >= PRESSURE_FRESHNESS_MS) {
        return unavailablePressure('pressure observation stale');
      }
      return observation;
    },
    refresh: () => {
      if (stopped) return Promise.resolve();
      if (inFlight !== null) return inFlight;
      const startedAt = Number(time.monotonicNow());
      let latest: HostPressureObservation = [];
      const probe = new AbortController();
      controller = probe;
      inFlight = new Promise<void>((resolve) => {
        finishRefresh = resolve;
      });
      const pending = inFlight;
      deadline = time.setTimeout(() => {
        deadline = null;
        const measured = latest.filter((reading) => reading.kind !== 'unobservable');
        observation = [...measured, ...unavailablePressure('pressure probe timed out')];
        observedAt = startedAt;
        probe.abort();
        finishRefresh?.();
      }, PRESSURE_PROBE_TIMEOUT_MS);
      deadline.unref?.();
      observationTask = observeHostPressure(
        platform,
        probe.signal,
        (reading) => {
          if (stopped || probe.signal.aborted) return;
          latest = reading;
          observation = reading;
          observedAt = startedAt;
        },
        time,
      )
        .then((reading) => {
          if (stopped || probe.signal.aborted) return;
          observation = reading;
          observedAt = startedAt;
        })
        .catch(() => {
          if (!stopped && !probe.signal.aborted) {
            observation = unavailablePressure('pressure probe failed');
            observedAt = null;
          }
        })
        .finally(() => {
          if (deadline !== null) time.clearTimeout(deadline);
          deadline = null;
          controller = null;
          inFlight = null;
          observationTask = null;
          finishRefresh?.();
          finishRefresh = null;
        });
      return pending;
    },
    stop: () => {
      stopped = true;
      if (deadline !== null) time.clearTimeout(deadline);
      deadline = null;
      controller?.abort();
      finishRefresh?.();
      return platform === 'darwin' ? (observationTask ?? Promise.resolve()) : Promise.resolve();
    },
  };
}
