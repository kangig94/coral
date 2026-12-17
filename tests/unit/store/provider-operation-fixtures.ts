import { resolve } from 'node:path';

import { testIncarnation } from '#tests/helpers/process-incarnation.js';
import {
  providerOperationRecordSchema,
  PROVIDER_OPERATION_RECORD_VERSION,
  type ProviderOperationRecord,
} from '#src/store/provider-operation-record.js';

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

export type ProviderOperationFixtureOptions = Readonly<{
  job?: number;
  revision?: number;
  retryNotBeforeMs?: number;
  retryCount?: number;
  /** For a caller that must agree with a real store row or a real set locator rather than this file's
   *  synthetic identities. Overriding them here keeps that caller off a second hand-assembled record — the
   *  shape that let this fixture and the schema drift apart once already. */
  operation?: ProviderOperationRecord['operation'];
  locator?: ProviderOperationRecord['locator'];
}>;

export function providerOperationRecord(
  phase: ProviderOperationRecord['phase'],
  options: ProviderOperationFixtureOptions = {},
): ProviderOperationRecord {
  const proxyInstanceId = options.operation?.proxyInstanceId ?? uuid(3);
  const common = {
    version: PROVIDER_OPERATION_RECORD_VERSION,
    operation: options.operation ?? {
      jobId: uuid(options.job ?? 1),
      operationId: uuid(2),
      proxyInstanceId,
      buildSetId: uuid(4),
    },
    locator: options.locator ?? {
      hostFingerprint: 'a'.repeat(64),
      proxy: {
        instanceId: proxyInstanceId,
        pid: 101,
        incarnation: testIncarnation(1_000),
        controlEndpoint: resolve('/tmp/coral-proxy.sock'),
      },
      guardian: {
        instanceId: uuid(5),
        pid: 102,
        incarnation: testIncarnation(1_001),
        controlEndpoint: resolve('/tmp/coral-guardian.sock'),
      },
      reaper: {
        instanceId: uuid(6),
        pid: 103,
        incarnation: testIncarnation(1_002),
        controlEndpoint: resolve('/tmp/coral-reaper.sock'),
      },
      containment: {
        pid: 101,
        incarnation: testIncarnation(1_000),
        processGroupId: 101,
        kind: 'process-group',
      },
    },
    jobLaunchEventSeq: 1,
    prepareAttemptNumber: 1,
    prepareAttemptKey: 'b'.repeat(64),
    revision: options.revision ?? 0,
    retryNotBeforeMs: options.retryNotBeforeMs ?? 0,
    retryCount: options.retryCount ?? 0,
    lastError: null,
  } as const;
  const prepared = {
    reservation: uuid(7),
    providerRoot: { pid: 104, incarnation: testIncarnation(1_003) },
    jointContainmentReceipt: 'containment-receipt',
  } as const;
  const authorized = { ...prepared, jointActivationReceipt: 'activation-receipt' } as const;
  const executing = {
    ...authorized,
    activationAck: {
      state: 'executing',
      activationFingerprint: 'c'.repeat(64),
      startedAt: '2026-08-09T12:34:56.000Z',
      hostSetFingerprint: common.locator.hostFingerprint,
      hostRef: {
        provider: 'codex',
        fingerprint: common.locator.hostFingerprint,
        instanceId: 'host-instance-1',
        leaseMode: 'job-exclusive',
        ownerJobId: common.operation.jobId,
      },
      committedThroughProviderSeq: 0,
    },
    committedThroughProviderSeq: 0,
  } as const;

  switch (phase) {
    case 'prepare-pending':
      return providerOperationRecordSchema.parse({
        ...common,
        phase,
        prepareSource: {
          jobLaunchEventSeq: 1,
          execution: 1,
          platform: 'linux',
          childAuthorization: {
            principalWire: {
              subject: 'agent',
              binding: { kind: 'project', root: process.cwd() },
              attenuatedCaps: ['liveness', 'jobs:read'],
            },
            namespace: 'tests',
            expiresAtMs: 60_000,
          },
        },
      });
    case 'guardian-activation-pending':
      return providerOperationRecordSchema.parse({ ...common, ...prepared, phase });
    case 'proxy-activation-pending':
      return providerOperationRecordSchema.parse({ ...common, ...authorized, phase });
    case 'activation-resolution-pending':
      return providerOperationRecordSchema.parse({
        ...common,
        ...authorized,
        phase,
        onNeverStarted: {
          kind: 'local-authorized',
          reason: 'The exact proxy attempt was proven never started.',
        },
        activationIndeterminate: {
          kind: 'terminal-failed',
          code: 'activation_indeterminate',
          reason: 'The proxy activation boundary could not be resolved.',
        },
      });
    case 'executing':
      return providerOperationRecordSchema.parse({ ...common, ...executing, phase, controlIntent: { kind: 'run' } });
    case 'prestart-cleanup-pending':
      return providerOperationRecordSchema.parse({
        ...common,
        phase,
        cleanupIntent: 'release-never-started',
        afterRelease: {
          kind: 'local-authorized',
          reason: 'The exact proxy attempt was proven never started.',
        },
      });
    case 'local-recovery-pending':
      return providerOperationRecordSchema.parse({
        ...common,
        phase,
        recoveryIntent: 'recover-local',
        reason: 'The exact proxy attempt was proven never started.',
      });
    case 'settlement-pending':
      return providerOperationRecordSchema.parse({
        ...common,
        ...executing,
        committedThroughProviderSeq: 4,
        phase,
        controlIntent: { kind: 'run' },
        terminalProviderSeq: 4,
        settlementIntent: 'release-after-terminal',
        settlementFailure: { elapsedMs: 0, observedAtMs: 100, containmentRequested: false },
      });
  }
}
