import { backendLog } from '../infra/backend-log.js';
import { sha256Hex } from '../infra/hash.js';
import { PROJECTION_JOB_COLUMNS, type ProjectionJobStoredRow } from './projection-row.js';
import type { RecoveryObservation } from '../recovery/phase-observation.js';
import { type Database, withImmediate } from '../store/db.js';
import type { JobProgressStore } from './contracts/job-store.js';
import { isCertifiable, type JobLocation, type JobLocationIndex } from './location-index.js';
import { UNOBSERVABLE_STAMP, type JobRecoveryClaim, type RecoveryEvidence } from './location-recovery-evidence.js';
import type { RecoverySubject } from '../recovery/containment.js';
import type { RecoverySourceFactoryPlan } from '../recovery/source-registry.js';
import { loadRetainedCurrentJob } from './retained-current.js';
import { jobLocationRecoverySource } from './location-recovery-source.js';
import { observeDatabaseReads } from '../recovery/read-observation.js';

type JobJournalEvidence = Pick<JobRecoveryClaim, 'seq' | 'retained' | 'dependency'>;

/**
 * Must cover everything a location is derived from besides its own record. Pruned progress must not unprove a claim;
 * any other event that disappears must leave the claim unproven.
 */
function jobJournalEvidenceReader(db: Database): (jobId: string) => JobJournalEvidence {
  const positionOf = db.prepare<[string, string], Pick<JobJournalEvidence, 'seq' | 'retained'>>(
    `SELECT COALESCE(MAX(seq), 0) AS seq, COUNT(*) - (
       SELECT COUNT(*) FROM events WHERE type = 'job.execution.progress' AND stream_id = ?
     ) AS retained FROM events WHERE stream_kind = 'job' AND stream_id = ?`,
  );
  const projectionOf = db.prepare<[string], ProjectionJobStoredRow>(
    `SELECT ${PROJECTION_JOB_COLUMNS} FROM projection_jobs WHERE job_id = ?`,
  );
  const workflowOf = db.prepare<[string], { seq: number; count: number }>(
    "SELECT MAX(seq) AS seq, COUNT(*) AS count FROM events WHERE stream_kind = 'workflow' AND stream_id = ? GROUP BY stream_id",
  );
  const childrenOf = db.prepare<[string], { job_id: string }>(
    'SELECT job_id FROM projection_jobs WHERE parent_workflow_job_id = ? ORDER BY job_id',
  );
  // ';' is the character after ':', so this range holds exactly the keys that start with `<jobId>:`.
  const finishingOf = db.prepare<[string, string]>(
    `SELECT * FROM recovery_quarantine
     WHERE boundary_id = 'job-execution-finishing' AND subject_key >= ? || ':' AND subject_key < ? || ';'
     ORDER BY subject_key`,
  );
  return (jobId) => {
    const { seq, retained } = positionOf.get(jobId, jobId) ?? { seq: 0, retained: 0 };
    return {
      seq,
      retained,
      dependency: sha256Hex(
        JSON.stringify([
          projectionOf.get(jobId) ?? null,
          workflowOf.get(jobId) ?? null,
          childrenOf.all(jobId).map((child) => [child.job_id, positionOf.get(child.job_id, child.job_id)]),
          finishingOf.all(jobId, jobId),
        ]),
      ),
    };
  };
}

export function certifyJobLocation(
  index: JobLocationIndex,
  epochKey: string,
  db: Database,
  jobId: string,
  observation?: RecoveryObservation,
): JobRecoveryClaim {
  return index.withRecoveryGuard(epochKey, () => {
    // Read first: a journal that moves before the location is derived must leave the claim behind it, never ahead.
    const journal = jobJournalEvidenceReader(db)(jobId);
    const location = loadRetainedCurrentJob(db, epochKey, jobId, index.jobsRoot, index.workflowReport);
    if (location === null || location.detail.kind !== 'recorded')
      throw new Error(`Job location evidence unavailable: ${jobId}`);
    index.register(jobId, epochKey, location.subject, undefined, observation);
    const recorded = index.recordExecutionDetails(jobId, location.executions ?? [], location.detail.value, observation);
    const certified = { jobId, ...journal, certifiable: isCertifiable(recorded) };
    // A pending admission must never be claimed: recovery leaves a claimed job alone, and would leave the admission too.
    return recorded.pendingAdmission === undefined
      ? index.claimRecovery(epochKey, certified)
      : { ...certified, stamp: UNOBSERVABLE_STAMP };
  });
}

function claimsMatchingJournal(
  db: Database,
  opened: ReadonlySet<string>,
  claims: RecoveryEvidence['jobs'],
): Map<string, JobRecoveryClaim> {
  const journalEvidence = jobJournalEvidenceReader(db);
  const matching = new Map<string, JobRecoveryClaim>();
  for (const jobId of opened) {
    const claim = claims.get(jobId);
    if (claim === undefined) continue;
    const { seq, retained, dependency } = journalEvidence(jobId);
    if (claim.seq === seq && claim.retained === retained && claim.dependency === dependency) matching.set(jobId, claim);
  }
  return matching;
}

function settleUnopenedLocations(
  index: JobLocationIndex,
  epochKey: string,
  unopened: readonly JobLocation[],
  observation?: RecoveryObservation,
): JobLocation[] {
  return unopened.flatMap(({ jobId }) => {
    index.retireNeverAccepted(jobId, epochKey, observation);
    const kept = index.read(jobId, observation);
    return kept === null ? [] : [kept];
  });
}

/** Retirement callers must retain synchronous recovery and certification. */
export function recoverJobLocations(
  index: JobLocationIndex,
  epochKey: string,
  store: JobProgressStore,
  observation?: RecoveryObservation,
): void {
  try {
    const db =
      observation === undefined
        ? store.getDb()
        : observeDatabaseReads(store.getDb(), observation, 'job-location-sources');
    index.withRecoveryGuard(epochKey, () => {
      withImmediate(db, () => {
        const recorded = index.unknownLocationHold(epochKey) === null ? index.recoveryEvidence(epochKey) : null;
        const evidence = recorded ?? { jobs: new Map(), foreign: new Map(), droppedLines: 0 };
        // An interrupted recovery keeps the claims it already appended only under a header this build can read.
        if (recorded === null) index.recordRecoveryEvidence(epochKey, evidence);

        const opened = new Set(
          db
            .prepare<[], { stream_id: string }>(
              "SELECT stream_id FROM events WHERE stream_kind = 'job' AND type = 'job.opened' ORDER BY seq",
            )
            .all()
            .map((row) => row.stream_id),
        );
        observation?.record('job-opened', { subjects: opened.size, reads: opened.size });
        const inventory = index.recoveryInventory(
          epochKey,
          { jobs: claimsMatchingJournal(db, opened, evidence.jobs), foreign: evidence.foreign },
          observation,
        );
        index.reconcileAdmissions(
          epochKey,
          db,
          observation,
          inventory.unverified
            .filter((location) => location.pendingAdmission !== undefined)
            .map((location) => location.jobId),
        );
        // Only the journal may say a job never opened; evidence and inventory are never authority to delete.
        const unopened = settleUnopenedLocations(
          index,
          epochKey,
          inventory.unverified.filter((location) => !opened.has(location.jobId)),
          observation,
        );

        const claims = new Map<string, JobRecoveryClaim>();
        const failures: unknown[] = [];
        for (const jobId of opened) {
          try {
            claims.set(
              jobId,
              inventory.verified.get(jobId) ?? certifyJobLocation(index, epochKey, db, jobId, observation),
            );
          } catch (error: unknown) {
            failures.push(error);
          }
        }
        observation?.record('job-locations', { subjects: opened.size - inventory.verified.size });
        if (failures.length > 0)
          throw new AggregateError(
            failures,
            failures.map((error) => (error instanceof Error ? error.message : String(error))).join('; '),
          );

        const highWaterSeq =
          db
            .prepare<[], { seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE stream_kind = 'job'")
            .get()?.seq ?? 0;
        observation?.record('job-high-water', { reads: 1 });
        index.clearUnknownLocations(epochKey);
        if (
          !inventory.unreadable &&
          unopened.every(isCertifiable) &&
          [...claims.values()].every((claim) => claim.certifiable)
        )
          index.recordCertificate(
            epochKey,
            [...claims.keys(), ...unopened.map((location) => location.jobId)],
            highWaterSeq,
          );
        index.recordRecoveryEvidence(epochKey, { jobs: claims, foreign: inventory.foreign });
        if (evidence.droppedLines > 0)
          backendLog.warn(
            `Job recovery evidence held unreadable lines: dropped=${evidence.droppedLines}; any job they covered was verified again.`,
          );
      });
    });
  } catch (error: unknown) {
    index.holdUnknownLocations(epochKey, error instanceof Error ? error.message : String(error), true);
    throw error;
  }
}

export function createJobLocationRecoveryRetryPlan(
  index: JobLocationIndex,
  epochKey: string,
  store: JobProgressStore,
  subject: RecoverySubject,
  observation?: RecoveryObservation,
): RecoverySourceFactoryPlan<{ epochKey: string }, { epochKey: string }> {
  return {
    source: jobLocationRecoverySource(epochKey, subject),
    policy: {
      processLocalCleanup: { kind: 'not-required' },
      hydrate: (raw) => raw,
      requiredObligations: () => [],
      settle: () => {
        recoverJobLocations(index, epochKey, store, observation);
        return { kind: 'advanced', outcome: 'settled', facts: [], detail: 'Job location inventory recovered.' };
      },
      onFault: (fault) => {
        index.holdUnknownLocations(
          epochKey,
          `${String(fault.error)}; recovery will re-run at the next coordinator start`,
          false,
        );
        return { kind: 'quarantine', detail: String(fault.error) };
      },
    },
  };
}
