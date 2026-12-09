import { readProjectionJobAddress } from '../../jobs/projection-row.js';
import { hintHistoricalHydration } from '../../jobs/historical-reader.js';
import { join } from 'node:path';
import { JobAddressing } from '../../jobs/addressing.js';
import { historicalSourceReader } from '../../jobs/historical-reader.js';
import { type CanonicalWorkDir } from '../../runtime/canonical-work-dir.js';
import type { InvocationContext } from '../../runtime/invocation-context.js';
import type { RpcPorts } from '../../transport/rpc/ports.js';
import type { ExpansionRequestPort } from '../../expansion/rpc-contract.js';
import { createCoordinatorRpcPorts } from './rpc-ports.js';
import type { createCoordinatorCoreContext } from './core-context.js';
import type { createCoordinatorExecutionAssembly } from './execution-assembly.js';
import type { createRecoveryAssembly } from './recovery-assembly.js';
import type { createProviderHostOwners } from './provider-host-owners.js';
import type { createProviderProxyContainment } from './provider-proxy-containment.js';

type CoreContext = ReturnType<typeof createCoordinatorCoreContext>;
type ExecutionAssembly = ReturnType<typeof createCoordinatorExecutionAssembly>;

export function createCoordinatorRequestPorts(input: {
  core: CoreContext;
  execution: ExecutionAssembly;
  readOnlyProjectRoot: CanonicalWorkDir;
  readOnlyInvocationContext: InvocationContext;
  recoveryQuarantine: ReturnType<typeof createRecoveryAssembly>['recoveryQuarantine'];
  providerHostAdministration: ReturnType<typeof createProviderHostOwners>['providerHostAdministration'];
  containProviderProxySet: ReturnType<typeof createProviderProxyContainment>['containProviderProxySet'];
  kbRpcPort: RpcPorts['kb'];
  expansion: ExpansionRequestPort;
  probeHistoricalClosure: (epochKey: string) => 'pending' | 'decided';
}) {
  const {
    core,
    execution,
    readOnlyInvocationContext,
    recoveryQuarantine,
    providerHostAdministration,
    containProviderProxySet,
    kbRpcPort,
    expansion,
    probeHistoricalClosure,
  } = input;
  const { runtime, world, state, jobLocationIndex, currentJobEpochKey, getProgressStore } = core;
  const { services, control, discuss } = execution;
  const activeJobDetail = (jobId: string) => {
    const detail = getProgressStore().loadJobDetailResponse(jobId);
    if (detail?.readiness !== 'queued') return detail;
    const reservation = world.launchCoordinator.reservationFor(jobId);
    return reservation?.kind === 'queued' && reservation.reason !== undefined
      ? { ...detail, queuePressureReason: reservation.reason }
      : detail;
  };
  const jobAddressing = new JobAddressing(
    jobLocationIndex.readOnlyView(),
    {
      epochKey: currentJobEpochKey,
      detail: activeJobDetail,
      address: (jobId) => readProjectionJobAddress(getProgressStore().getDb(), jobId),
      visitProgress: (_epoch, read) => getProgressStore().visitProgress(read),
      readWaitAdmissions: (jobIds, epochKey, session) =>
        services.getExecutionService(readOnlyInvocationContext).readWaitAdmissions?.(jobIds, epochKey, session) ?? [],
      observeWaitCarriers: (jobIds, signal) =>
        services.getExecutionService(readOnlyInvocationContext).observeWaitCarriers?.(jobIds, signal) ??
        Promise.resolve({ unknownJobIds: [...jobIds], interrupted: [], frontier: 0 }),
      readWaitAdmission: (jobId, epochKey, session) =>
        services.getExecutionService(readOnlyInvocationContext).readWaitAdmission?.(jobId, epochKey, session) ?? null,
      abort: control.abortJobs,
    },
    () =>
      [
        join(runtime.paths.coral.store.dbDir, 'store.db'),
        join(runtime.paths.coral.generation.legacyDataRoot, 'store', 'store.db'),
      ].some((path) => runtime.storage.existsSync(path)),
    (epochKey) => probeHistoricalClosure(epochKey),
    historicalSourceReader(jobLocationIndex),
    (jobId, execution) =>
      getProgressStore().getResultExportOwner().observeResultAvailability(jobId, undefined, execution),
    (jobId, execution) => {
      hintHistoricalHydration(jobLocationIndex, jobId);
      getProgressStore().getResultExportOwner().hintRepair(jobId, execution);
    },
  );

  const rpcPorts = createCoordinatorRpcPorts({
    services,
    createOwnerInvocationContext: core.createRecoveryInvocationContext,
    time: runtime.time,
    jobAddressing,
    waitHandoverSignal: () => state.waitHandover.signal,
    getProgressStore,
    world,
    recoveryQuarantine,
    providerHostAdministration,
    containProviderProxySet,
    kbRpcPort,
    discuss,
    expansion,
  });
  return { jobAddressing, rpcPorts };
}
