# TODO — give a failed job-location recovery an unattended retry

**Status**: open. Per-job recovery evidence kept both behaviours below unchanged.

## One failure ends the recovery for its epoch

Startup runs `recoverJobLocations` in `src/jobs/location-recovery.ts` as one containment subject: the active epoch, with the `until-cleared` revision that `jobLocationRecoverySource` in `src/jobs/location-recovery-source.ts` gives it. A failure makes `createJobLocationRecoveryRetryPlan` answer `quarantine`, and `quarantineSkips` in `src/recovery/containment.ts` skips an `until-cleared` row on every later boot. The recovery is never called again, so a single transient failure, such as a full disk or a lock timeout, costs as much as a permanent one.

The hold written by the same fault says "recovery will re-run at the next coordinator start". No boot does that. The only exit is the `coordinator.recovery_quarantine.clear` request, an operator decision that principle 12 withdraws.

## What it risks

While the row stands:

- The epoch's unknown-location hold stays, and `JobLocationIndex.certify` in `src/jobs/location-index.ts` issues no certificate under a hold. Once the epoch's revision moves past its last certificate, `resultsReleased` stays false and retention cannot release the epoch.
- A location that a crash left with a pending admission is not settled at startup.
- Claims keep being appended to the recovery evidence, and only a recovery rewrites that file.

## One underivable job voids every other job's claim

`recoverJobLocations` certifies the siblings of a job whose location cannot be derived, then throws, and the hold that follows voids every claim in the epoch. Each recovery that does run is therefore a full pass for as long as that one job stays underivable.

The skip above currently hides this. Making startup retry without also isolating the failing job would turn one permanently underivable job into a full pass on every boot, so decide the two together.

## Owner

The job-location recovery owns both decisions: its subject revision and fault disposition in `src/jobs/location-recovery.ts` and `src/jobs/location-recovery-source.ts`. `src/recovery/containment.ts` applies `until-cleared` as declared and serves every other boundary, so it is not where this changes.

[`quarantine-terminal-without-session.md`](./quarantine-terminal-without-session.md) covers rows whose source no longer yields the subject. This source still yields its subject on every boot, so that re-evaluation would not reach it.

## Start condition

Choose a retry that each boot may take without an operator, and a durable per-job disposition for a location that cannot be derived. The disposition must keep withholding the epoch's certificate while letting the other jobs keep their claims.
