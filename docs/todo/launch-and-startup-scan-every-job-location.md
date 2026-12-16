# TODO — stop launch and startup from reading every job location

**Status**: open. The cost has not been measured on real data.

`recoverJobLocations` no longer rereads unchanged records, but other readers on the way to a serving coordinator still do. `JobLocationIndex.locations` in `src/jobs/location-index.ts` parses every record on each call. `JobLocationIndex.locationsFor` scans them all the first time an index instance is asked, then rereads the epoch's own records on every call. No result outlives its process.

## The readers

- `controllerBuild` in `src/coordinator-launch/controller-build.ts` builds a new index and scans it each time launch selects a candidate, before any coordinator exists. It scans even when custody names no durable CLI job.
- `prepareRetainedControllerHandoff` in `src/coordinator/services/startup-retirement.ts` scans when no coordinator serves and no earlier succession decides the startup. `controllerBuild` also calls it for an unresolved durable CLI job.
- `resolveUnservedSuccession` in `src/coordinator/lifecycle.ts` builds another index to ask whether a committed epoch still has live jobs.
- `createStartupMintAuthorizer` in `src/coordinator/services/startup-retirement.ts` reads an epoch's locations before replacing it.

## What it risks

Launch time still grows with the number of jobs ever run, and the caller waits for it. The startup reads count toward the `kernel` phase and the launch reads toward none, so the `job-locations` phase never shows them. The installation that prompted the recovery change held about 19,900 records, and its 6.0 s `kernel` phase has not been attributed.

## Owner

`JobLocationIndex` owns any narrower read these callers need; `src/coordinator-launch/` and `src/coordinator/services/startup-retirement.ts` own asking for less. `controllerBuild` is the smallest first step: custody already names the job ids it asks about, so keyed reads can answer it.

Recovery evidence is not a substitute. A claim carries no disposition, and evidence never authorizes release or retirement.

## Start condition

Time `controllerBuild` and `prepareRetainedControllerHandoff` against a copy of a store with thousands of location records, then change only the readers whose cost shows.
