# Design Rationale

This document captures the **why** behind Coral's architecture: the choices that shape `src/` and the rules in `.claude/rules/design-philosophy.md`. `docs/architecture.md` describes **what** the system is; this file explains **why it is that shape and not another**.

The intended audience is a contributor (or LLM) who already knows the codebase and is about to make a non-trivial change — e.g., adding a domain, splitting an authority, or changing a fault payload — and needs to know which load-bearing assumptions a refactor must preserve.

## 1. One Coordinator, Two Authorities

Coral has **two distinct truths**, not one. Forcing a single substrate on both would distort one of them.

### 1.1 Why a Journal for process-like domains

Jobs, discussions, and workflows are **temporal**: their executions and control phases unfold in ordered steps and end. Provider conversation continuity is part of the job stream. The ordered event history _is_ the story; replay reconstructs any projection at any past `seq`. Causal references (`causeRef = { stream, seq }`) and cross-stream atomicity fall out naturally from a single global ordering.

Global ordering is cheap: SQLite ROWID is monotonic per database, so every event has a universally comparable `seq`. Cross-log ordering would be expensive — one journal avoids that cost.

### 1.2 Why a Corpus for knowledge-like domains

KB notes, sources, principles, communities, and wiki entries are **spatial**: they accumulate, get edited, reference each other. What matters is the current state, not the sequence of edits. Obsidian-as-editor reinforces this — users edit markdown files directly; the filesystem _is_ the truth they see and manipulate. Wiki entries push this further with a strict 2-section body (`## Understanding` rewritable summary, `## Knowledge` self-organizing list of `[[wikilinks]]` where each link owns its own evidence timeline as nested sub-bullets) — link removal physically removes the evidence with it, so no separate sync layer is needed.

Event-sourcing the KB would force bi-directional sync: external edits → synthetic events → reconstructed markdown, with conflict resolution for Obsidian-vs-coordinator races. The filesystem already offers atomic rename; git already provides sync. Reinventing these inside a journal adds complexity without elegance gain.

The same principle applies to Corpus derivatives, not just authored markdown. Expensive LLM derivatives carry their input provenance in the tracked file that owns them: note/source classification writes `inputFingerprint` and peers compare it to the indexed body hash; community summaries write `summaryInputFingerprint`, which a peer recomputes from the community's current input documents and skips the LLM summary when it matches. Token savings and conflict avoidance are one mechanism: sync the derivative with the input it summarizes so another full curator can skip the LLM without asking a leader.

Derivative conflicts are made impossible where the format allows it, not resolved after the fact. The entity graph merge driver canonical-sorts `ours ∪ theirs` and runs `consolidateEntityGraph` to an idempotent fixpoint; the markdown merge driver unions frontmatter set fields (`tags`, `principles`, `related`) and leaves only genuine same-region body prose edits to `git merge-file`. Derivatives and frontmatter are conflict-free by construction without the LLM; only genuine same-region body-prose conflicts fall back to the LLM as a last resort, with recovery-ref/quarantine as the final safety net.

### 1.3 Why one coordinator over two authorities

Single-writer discipline eliminates distributed-consensus machinery. The coordinator:

- Appends events to the Journal (SQLite `BEGIN IMMEDIATE`).
- Mutates the Corpus atomically via `writeFileAtomic` under a per-Corpus mutation lock.
- Owns live state (admission, host pool, subscriptions) that spans both authorities.

The daemon's existence is justified by **live-state ownership**, not by gatekeeping reads — read-only paths access either authority without invoking the coordinator. Library-direct readers open SQLite read-only and read Corpus filesystem directly.

Corpus-scale rebuilds are not ordinary mutations. A point mutation changes authority: it writes markdown, SQL state, or another authoritative surface and therefore needs the mutation lock. Rebuilding a derived artifact is different: scans, index materialization, manifest-surface preparation, authority-baseline replacement, and text projection preparation are rebuildable consequences of the Corpus authority. Those steps run lock-free against a captured snapshot and stage discardable artifacts; the mutation lock is entered only for the O(1) seq-guarded swap that adopts the staged derivative if the authority sequence still matches. A stale derivative is thrown away and retried, not allowed to block foreground authority writes.

### 1.4 Why no cross-authority references

Journal events do not embed Corpus entries via a typed pointer. The two authorities are independent: process-like state (Journal) does not reference knowledge-like state (Corpus), and the recovery paths of each authority do not consume the other's events as input.

KB has its own retry/rebuild surface (`kb_curate_retry_queue`, Corpus rescan, authority baseline rebuild). Job lifecycle records the _fact_ of a hosted KB attempt and its failure on the hosting `job/<id>` stream, but the slug/identity of the targeted KB entry is the caller's input and is not re-persisted into the Journal envelope.

If a future surface ("cited evidence" UI, forensic listener) needs cross-authority references, that surface introduces the shape together with its consumer. The architecture does not pre-declare a placeholder.

## 2. Causal-graph Faults vs Composable Union

An earlier design considered a "composable `CoralFault` union" — each domain contributes variants, and the job terminal wraps them. That design's costs:

1. **Duplication**: the fault's payload would appear twice — once as the domain event, once wrapped in `CoralFault`. Every field on the domain event would be mirrored on the union variant.
2. **Synchronization burden**: adding a field on a domain fault event would require updating the union variant and its describer. Two places to touch per evolution.
3. **TypeScript coupling**: the top-level union would import from every domain, creating a central coupling point readers had to chase.
4. **Loss of atomicity**: even with the union, nothing would tie the domain event and the job terminal into one commit — partial truth was possible.

The causal-graph model solves all four:

1. **Single source**: the fault lives once on the originating stream.
2. **No sync burden**: evolving the domain event requires zero changes at the job level.
3. **No central union**: the job terminal references by `CauseRef = { stream, seq }`.
4. **Atomic by construction**: every event in a causal chain lands in one SQL transaction.

The only price: CLI renderers dereference `causeRef` at read time. This is modest; projections may denormalize the first hop later if rendering latency becomes load-bearing, but the authoritative data stays single-sourced.

`JobLifecycleFault` is the one remaining typed ADT — reserved for wrapper-local failures with no originating domain event (`wrapper_lost`, `wrapper_crashed`, `ghost_launch`).

## 3. Provider Streams over Provider Servers

The pre-rewrite shape had competing implementations of "provider call": direct exec adapters, session drivers, and app-server runners. Current provider calls are composed from three orthogonal concerns:

- pure execution
- session continuity tracking
- provider-server lifecycle

A stream + middleware lets each concern be named once and composed:

```ts
const claudeSessionProvider = compose(
  sessionContinuity('claude', claudeBrokerContinuity),
  appServerSession(claudeAppServerContract),
  claudeSessionKernel,
);
```

For provider-server-backed providers, `sessionContinuity` is the **outermost** middleware so that a single continuity authority observes the full downstream stream — including transport-close events from `appServerSession` via `runtime.continuityBridge`. `appServerSession` surfaces typed close-state through the bridge but never emits `continuity` itself and never rewrites downstream terminal outcome.

Claude is one of these provider-server-backed providers. The broker helper supports two transports under the same broker RPC surface. The default `print` transport starts `claude -p` with stream-json input/output and drives turns over JSONL. The opt-in `tui` transport starts interactive `claude`, waits for terminal readiness before writing the first turn, and reads Claude JSONL transcripts for completion. A resume request selects its transport exactly as a first launch does: the PTY package is absent from an installed plugin, so continuation must not depend on it. Both transports continue a conversation with `--resume <conversationRef>`. Effective transport is part of provider-server/controller reuse identity, so print and TUI executions never share a host.

The same provider boundary is the usage boundary. Raw provider counters are normalized once to the additive `UsageSummary` buckets before jobs see them, then stored in `job.execution.outcome.accepted` under `diagnostics.usage`. `job.execution.ended` only cites that outcome through `causeRef`. Coral does not invent missing cost: Claude print contributes provider-reported cost for a first launch; a Claude print continuation contributes tokens only, because its reported total covers the whole conversation; Claude TUI contributes tokens only; and Codex contributes tokens only after subtracting cached input from fresh input. Token totals are render-time derivations, and workflow totals are read-time sums over every relevant ended child execution's diagnostics rather than facts written onto `workflow.completed`.

Adding a new provider is declaring its middleware stack, but managed artifact ownership also carries a hard registration gate: `ProviderRegistry.register` rejects a managed definition unless it declares the versioned `provider-artifact-discard.v1` protocol with both `discardArtifacts` and `reconcileDiscard`. Reconciliation is closed over `applied | not-applied | definitive-failure | unknown`, so an unknown discard cannot be silently treated as success. Provider implementations stay pure: they emit bodies only. The coordinator wraps each body in an envelope (`seq`, `ts`, `stream`, `refs`) and appends to the Journal. Providers never touch envelopes, seqs, or the Journal directly.

### 3.1 Why mutation ambiguity and supervision loss are separate axes

A failed provider-proxy mutation raises two independent questions: **could the remote mutation have taken effect**, and **does that ambiguity threaten continued supervision of the set**? The first distinguishes a proven pre-effect refusal from an indeterminate result. The second determines whether containment is justified. A replay-safe attach, settle, or stop can have an indeterminate result while its durable phase retains retry ownership; that is an operation incident, not proof that live siblings have lost supervision.

Retry-safe incidents therefore travel a repeatable, non-consuming channel and record `preserve`. They must not occupy the one-shot terminal authority-fault latch, because consuming that latch authorizes a set-wide transition rather than merely reporting one failed operation call. Control-channel closure is different: it is evidence that the supervisory authority itself is gone, so it overrides the individual method's disposition even when that method is retry-safe.

The destructive boundary encodes the same distinction. Reaping a set with live claims requires a containment-qualified terminal fault; faultless retirement may reach `stopAndReap` only with literal `liveClaims: 0`. The rejected alternative is the old one-axis rule that treated “may have taken effect” as authority loss by itself. Under that rule, an unrelated replay-safe settlement failure could reap executing siblings even though their supervision remained intact. Approximate idleness or a non-consuming incident is likewise not a substitute for either qualification.

An unconfirmed operation cancellation closes proxy admission while live siblings drain for
`SEMANTIC_OPERATION_CANCELLATION_TIMEOUT_MS` (10 seconds, the existing SIGTERM plus SIGKILL grace).
Expiry moves the runtime to retained quarantine; it does not stop a sibling or invoke set relinquishment.
The proxy keeps the unresolved cancellation and its rejected promise, and `operation.status.v1` reports
its `cancellationHold` with the phase, reason, bound, remaining sibling count, and exit. The coordinator's
unsettled operation record remains recovery-owned. A sibling leaves the hold after settlement releases
its semantic handle, or after its own cancellation has completed or become unconfirmed. Once every
sibling has left, the proxy invokes set relinquishment exactly once. Pump completion alone does not
discharge a started sibling's settlement obligation. No operator action is needed for either exit.

### 3.2 Why workflow slot identity is not job identity

A workflow slot is stable semantic lineage. A child job is the slot's conversation; its executions are the slot's generations. The slot's initial child receives one canonical UUID job id, and stale replacement resumes that same job as execution `#n+1` after finishing and native-file restore. Slot identity stays separate from runtime job identity, and executions have no id beyond the job and ordinal. Cold-boot recovery interprets recorded results and closes interrupted workflows without launching missing slots or replacement executions.

The rejected alternative was to widen the provider-proxy operation-identity schema to accept slot-shaped values as job ids. During a hot upgrade, a new coordinator and previous-build proxies coexist; the coordinator could then send the widened value to a proxy whose strict UUID schema rejects it before the provider starts. Keeping the proxy wire job identity canonical-UUID-shaped across executions avoids that mixed-version failure instead of making slot identity double as job identity.

### 3.3 Why one conversation is one job

A provider conversation is linear: Coral has no fork, and only one execution can be open at a time. Giving each turn a new job id would make callers follow a chain just to observe or address the same conversation. Giving the conversation a second Coral id would duplicate binding, continuity, ownership, and exclusivity state. Instead, `job.opened` owns the conversation facet and every turn is the next ordinal on that job's stream. The native `conversationRef` is provider vocabulary, not another Coral identity. `jobs:execution-order` enforces exclusivity without a session claim or continuation lease.

An accepted outcome and an execution end are separate facts. `job.execution.outcome.accepted` preserves the result once in the Journal; the finalizer settles provider ownership and retention before `job.execution.ended` cites it. This makes finishing observable and prevents a continuation from racing an old archive or discard. Per-execution result files preserve each turn, while one atomically committed conversation archive supplies the latest native bytes. Restore never overwrites an existing native file, since that file may contain newer provider truth.

`JobSendService` owns admission and replay for that conversation; the launch shell owns request commit and activation. Binding each attempt to one execution boundary prevents a lost response from delivering to a successor. See the [send envelope and replay contract](./cli-errors.md#jobs-send-outcomes).

## 4. Two Consumer Interfaces

Journal and Corpus consumers are deliberately split:

- **Journal consumers** advance against a single `events.seq` axis. Two flavors:
  - _Cursor-only_ base projections (jobs/discuss/workflows): rows are written by the commit-time reducer inside the same `BEGIN IMMEDIATE` that appends the events; the driver only advances the durable cursor on `notify`.
  - _Apply-kind_ expansion-tier consumers: range-based replay through `apply({ upToSeq, signal })`.
- **Corpus consumers** advance against `(contentSeq, metadataSeq)` pairs. Snapshot-based content-hash diff through `apply({ snapshot, journalReader, corpusStateReader, projectionInput, signal })`.

A unified interface would have to embed both shapes; one would always be a no-op for half the consumers. Splitting the interface reflects the different freshness mechanics directly.

`ConsumerDriver` owns both flows: it receives `notify(authority, version)` after authoritative writes and exposes `waitFreshUntil(authority, version, consumerId)` as a condition-variable wake (not polling). For cursor-only registrations, the driver advances the cursor and resolves waiters directly. For apply-kind registrations, the driver drains in a single-in-flight microtask and persists the cursor only after `apply()` returns cleanly — so apply-kind `apply()` must be **idempotent** (a crash between apply and cursor persistence re-applies the same range on next start).

## 5. Single Runtime World

Backend I/O flows through Runtime ports selected at composition. Domains and coordinator services receive `time`, `storage`, `paths`, `process`, `ids`, `env` through ports rather than reading ambient state.

### 5.1 Why flavor is input, not ambient

The build flavor (`prod` / `dev`) is resolved once at the bootstrap edge from `CORAL_FLAVOR` or the bundle manifest, then **passed as an argument** to `createRealRuntime(flavor)`. The runtime's `paths.coral` exposes the resolved path families. Domains and coordinator services consume paths through this port.

There is no `setBuildFlavor`, no `currentBuildFlavor` global, no lazy port construction guarded by `E_FLAVOR_NOT_SETTLED`. A process-wide singleton would force lazy port resolution, which would force defensive `try/catch` fallbacks at every consumer, which would invite parallel access paths (factory + port) that drift apart. Threading flavor as input collapses all of that.

Module-level helpers like `composeCoralPaths(flavor, opts?)` exist for the bootstrap edge; downstream code reads paths from `runtime.paths.coral`, never by recomputing from a global.

### 5.2 Why eager port construction

Port objects are eager constants: `runtime.paths.coral` is composed once at `createRealRuntime(flavor, opts?)` and is referentially stable across accesses. Tests that mock `node:os.homedir()` per-test must construct the runtime _after_ the mock is set; do not rely on lazy re-evaluation. Lazy ports invite "did the value change since I read it last?" bugs that don't exist if the port is materialized once.

### 5.3 Per-project data dir is a composed path family, not an ambient read

The per-project data directory is a first-class `CoralPaths` family (`runtime.paths.coral.projects`), flavor-separated like every other family (`projects` for prod, `projects-dev` for dev — enforced by `tests/invariants/flavor-path-separation.test.ts`). `runtime.paths.projectData(projectRoot)` resolves to `<coralRoot>/projects/<source-slug>` by composing the git-derived source (`projectSource`) with the composed root; the KB memo scratch tree then lives at `<projectDataDir>/memo` (the `/memo` subdir is appended by `kb/paths.ts`, not part of the `projects` family shape). KB memo ops and `promote`/`adopt` receive the already-resolved data dir; they never recompute it from a bare `coralRoot()`.

This closed a real gap: the dir was previously computed ad-hoc by a `projectDataDir(projectRoot)` helper co-located with source resolution (since removed from `infra/project-source.ts`, which now owns project-source resolution alone — `resolveProjectSource` plus `parseRemoteSource` (exported so `clients/hooks/lib/hook-utils.mjs` can mirror the same rule), never the data directory), built from a bare `coralRoot()` (ambient `homedir()`) that bypassed the runtime port. That made it impossible to isolate in tests without mocking `node:os` — any test exercising memo paths leaked empty `~/.coral/projects/*` dirs into the developer's real home. Tests now isolate the whole tree via `createRealRuntime(flavor, { baseDir })` or `SimulationRuntime { roots.coralRoot }`; `vitest/no-real-coral-leak.ts` fails the default, integration, and e2e-lifecycle runs on attributed attempts to mutate the OS account home’s `.coral` tree. See [test write isolation](build-system.md#test-write-isolation).

### 5.4 Provider accounts are request authority, not daemon identity

Coral's daemon is an appserver-shaped process: one canonical coordinator, journal, provider-host pool, and KB runtime serve every invocation of the installed bundle. It therefore cannot use the environment of the process that happened to boot it as provider-account authority. The invoking CLI captures `CODEX_HOME` and `CLAUDE_CONFIG_DIR`; provider-owned codecs canonicalize them before IPC transports the resulting caller scope. The daemon state tree remains account-neutral and contains no account-derived routing.

The binding is explicit and durable, but its guarantee is provider-specific. Codex owns an account binding to its provider-managed workspace routing subject. Claude owns a profile binding because its supported CLI surface exposes no stable non-secret account identity. Calling both of these "verified accounts" would overstate the Claude guarantee.

A provider job owns one conversation and its strict binding in the conversation facet. Workflow and discussion aggregate roots own their complete provider scopes and lifecycle; they create a provider job only when a conversation begins. Every job declares an `ExecutionOwner` independently of continuity. A system one-shot binds the configured named system scope at each use.

Every launch decodes the complete available scope and binds the selected profile before allocation. Resume, restart recovery, one-shot provider work, and artifact discovery rehydrate stored bindings rather than reading ambient process env. Execution env is closed over a small inherited base, validated request config, binding-derived routing, and server-minted child authority. Credential overrides and unrelated inherited variables are rejected or removed. Claude's broker is account-neutral: an explicit selector emits the bound `CLAUDE_CONFIG_DIR`, while the caller-local default emits the exact bound `HOME` and no daemon-inherited Claude selector. Codex hosts are keyed by the bound home. Unsupported alternate selectors fail closed because they are outside those binding models.

The design is organized by authority role, not by a prescribed per-file layout:

| Role                                 | Owner                                 | Invariant                                                                                         |
| ------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Caller selection capture             | Local CLI invocation                  | Capture only profiles the operation can launch; never derive them from daemon boot env            |
| Provider vocabulary and dispatch     | Provider registry/contracts           | Decode complete scopes, choose the registered provider codec, and render typed failures           |
| Profile canonicalization and binding | Provider-owned codec                  | Codex proves a workspace account subject; Claude proves only canonical profile continuity         |
| Durable provider continuity          | Provider job's conversation facet      | Persist the strict binding before allocation and reuse it for resume/recovery                     |
| Generic work ownership               | Job `ExecutionOwner`                  | Name provider-session, workflow, discussion, or system-task ownership independently of continuity |
| Multi-provider request authority     | Workflow or discussion aggregate root | Persist the complete caller scope used for future child binding                                   |
| Daemon-internal authority            | Named system scope                    | Bind the configured profile at each use; never fall back to daemon credentials                    |
| Process routing                      | Provider runtime adapter              | Derive the closed execution environment only from the bound provider profile                      |

A store-format change still creates a fresh SQL authority; it does not migrate old rows into the new database. The active `StoreFormatFingerprint` covers executable SQL and persisted codecs. A fingerprint difference therefore requires a new epoch, but it does not authorize abandoning a known job. `createStartupMintAuthorizer` in `src/coordinator/services/startup-retirement.ts` checks custody and historical job locations before granting mint authority. A build whose installed root still validates may reopen the old epoch exactly for live work; an unopenable epoch remains protected, with known ids addressable as unresolved. The previous generation's flat store remains outside current-epoch discovery.

Historical addressing starts at the epoch layout. Jobs kept in the flat stores written before it (the pre-`gen2` root and `gen2`'s flat `store/store.db`) are never indexed or read: that history was stranded when the epoch layout replaced them, and reading it would need a reader for every format those builds wrote. Only the existence of such a store is observed. `jobs detail`, `jobs wait`, and `jobs abort` on an id no epoch knows therefore all answer `job_pre_epoch_history` while one exists, and `job_not_found` (or, for `jobs wait`/`jobs abort`, `jobs_not_found`) otherwise, so a job that may have run there is never reported as one that never existed.

A private `.mint-<uuid>` directory and its contained `.lock` publish the complete successor atomically. Before publication, old positive epochs are protected outside shipped sweep selectors; a full lineage key distinguishes a later numeric reuse. The store's post-ready sweep requires owner-certified execution closure and `JobLocationIndex.resultsReleased` for the same key. This is why keeping two numeric epochs cannot be a retention rule: the number of newer epochs says nothing about unsettled custody or readable results. The closure and result evidence live outside the directory they authorize deleting. An undecidable epoch stays `unrecoverable-retained` while another epoch serves.

Fresh SQL authority means the new database starts with schema defaults for its journal, projections, corpus, and recovery tables. `JobLocationIndex` in `src/jobs/location-index.ts` and retained historical readers keep job identity and terminal results outside that authority; they do not upcast old rows. Export retention prunes a job directory after the latest execution's end, subject to result-release evidence; this also bounds archive-backed `jobs send` continuation, workflow replacement, or discussion continuation. Data migration itself remains in [`no-store-migration-path.md`](todo/no-store-migration-path.md).

## 6. Curiosity-Driven Expansion (Zelda Metaphor)

Coral ships as a lightweight plugin (~3MB bundle): install gives a fully functional system for its zero-config surface (CLI, jobs, sessions, discuss, workflow, KB FTS). Gemini and ONNX are optional first-party embedding engines. Vector retrieval remains a provider-neutral extension point and additionally requires an external engine that fills `kb.vector`; no current first-party package does so. Users opt into available heavier capabilities via the `/equip <name>` skill.

### 6.1 UX philosophy

Equipment is **curiosity-driven, never enforced**. A user scanning the CLI notices `/equip` exists, reads what's in the catalog, and picks something interesting if they want to. Nothing prompts, nags, or requires them to equip. The base tier remains fully functional forever — equipping is a **reward for curiosity**, not a completion requirement.

The metaphor: Link's base sword always works. Finding the bow is exciting because it opens new play, but Link was never broken without it. Coral's base tier always works. Finding a specialized engine is exciting because it sharpens KB search, but KB was never broken without it.

### 6.2 Engine vs Expansion

Two terms describe distinct facets, not synonyms:

- **Engine** = data/source identity, the noun: source under `src/engines/<id>/`, rebuildable local state under `~/.coral/gen2/data/engines/<id>/`.
- **Expansion** = lifecycle pattern + user verb: the KB daemon invokes an `Expansion` body under a scope, and users run `coral-cli expansion equip <name>` (or the `/equip <name>` skill).

Expansion-backed engines ship one Expansion. Install-only packages such as tokenizer/model artifacts can support an engine without registering an Expansion body.

### 6.3 Expansion principles

1. An Expansion **fills a declared capability or retrieval role**; it does not add new commands. A filled slot may previously have been empty, so a base replacement is not assumed.
2. An Expansion **never writes an authority**. Journal events and Corpus markdown remain truth; an Expansion maintains rebuildable projections or provider runtime state.
3. Every equipped projection is **rebuildable from the authority it serves**. Journal-backed Expansions replay events; Corpus-backed Expansions diff Corpus snapshots.
4. **Unequipping** releases only capabilities, roles, consumers, and artifacts owned by that scope. A base provider is used only when one is independently registered.
5. Bundled fallback engines are statically linked and loaded by the KB daemon's boot pass. Installed-tier entries load through dynamic import during equip, after their install dependency is available.
6. An Expansion is **never prompted**. Discovery is through `/equip --list` or documentation, not through nagging.

Each `RuntimeBinding<T>` accepts at most one bound value; binding occupancy is enforced inside the binding primitive, not by lifecycle bookkeeping.

## 7. Recovery Model

### 7.1 Journal recovery

Recovery = **co-transactional projection state + reconciliation**. Base journal projections are written inside the same `BEGIN IMMEDIATE` transaction that appends their source events, so a clean restart resumes from the durable projection state directly. A startup reconciliation pass re-reads any work that did not have time to terminate cleanly and appends new facts when the world disagrees with the projected state.

Replay-from-zero exists as a regression test fixture, not a production recovery path. Production never re-derives projections from events on a clean restart.

### 7.2 Corpus recovery

Recovery = **rescan + staged projection reconciliation**. There is no event history to replay; the markdown filesystem _is_ the truth. Coordinator startup scans the Corpus, diffs content/metadata hashes against last-known state, reconciles any interrupted staged projection commit, and rebuilds retrieval projections via the registered CorpusConsumers.

External edits (Obsidian, git pull, direct filesystem writes) are first-class — the rescan absorbs them without backfilling synthetic events.

Corpus rebuilds follow a lock-free derive / stage / seq-guarded swap lifecycle. The expensive work derives from a captured `(contentSeq, metadataSeq)` snapshot outside the mutation lock and writes only to staging. Commit briefly re-enters the mutation lock, re-checks the snapshot sequence and generated-community generation, then swaps active pointers for the staged index, manifest surface, and authority baseline. If either guard is stale, the staged derivative is discarded and freshness remains eligible to retry.

This is deliberately not a reader-writer lock. A reader-writer lock would still make foreground mutations queue behind long-running readers or rebuild readers, and it would blur the authority boundary by treating rebuild work as protected access to live mutable state. The Corpus authority is already the serialization point; derivative rebuilds should be optimistic and discardable, not readers that hold shared locks for seconds.

There is one serving owner for projections with live runtime state. A projection that depends on resident analyzers, caches, or engine leases is served by the process that owns those resources. Other processes may read authority directly, but they do not reconstruct a competing live projection runtime.

## 8. Transport: IPC for CLI, HTTP for Remote

Local CLI commands that need a served runtime, mutation, or subscription go through the coordinator over **IPC** (`coordinator.sock`, authenticated). `directRead` commands bypass IPC and read authority directly through `read-model/CoralStore`. The HTTP gateway is server-side exposure for non-CLI consumers (`coral-reef`, future browser/external clients) plus the operational carveouts (`/health`, `/admin/shutdown`, `/events/stream`).

HTTP is _not_ a CLI dispatch path — remote CLI dispatch is not supported.

### 8.1 Why command-class routing

`CommandClass` enumerates four values: `directRead`, `servedRead`, `mutate`, `subscribe`. The CLI dispatch decides per command:

- `directRead` → `read-model/CoralStore` direct library reads.
- `servedRead`, `mutate`, or `subscribe` → IPC.

`kb search` is a `servedRead`: the daemon owns the hot KB search runtime and its language analyzers. KB metadata/read commands such as `kb read`, `kb principles`, source/wiki/memo lists, and community summary reads remain `directRead`s.

Invariant: authority reads are direct; served projections are read through the process that owns their live runtime. Markdown and SQLite authority reads do not require the coordinator. Search and other projection reads that depend on live analyzer/runtime residency do require the serving owner instead of rebuilding or loading an alternate read-side runtime.

Command class is the routing axis, not transport-aware code paths in domain logic. IPC and HTTP share identical coordinator RPC semantics; only wire format differs.

### 8.2 Single-writer discipline

Even with two transports (IPC + HTTP), there is exactly one coordinator per Coral installation; the IPC bootstrap reconciler in `transport/ipc/ensure.ts` enforces the singleton through observation states (`absent | starting | sick | healthyCompatible | ...`) and bounded actions (`wait | requestShutdown | ensureReplacement | ...`). The singleton itself is held by exclusive ownership of the canonical IPC socket — `lifecycle.ts` calls it "socket-as-lock", and a contender proceeds only once its own bind succeeds. Authentication and signal verification constrain what a contender may _do_ about an incumbent; they do not create the singleton. Sick replacement asks the incumbent to stand down over an authenticated channel, and escalates to signals only after re-verifying the target pid against a baseline **the contender itself observed** — a process start time is derived from `/proc/stat` btime, which each process caches, so a value another process reported is not a baseline this one can compare against.

Reaching a draining incumbent for a route the operational catalog admits while draining does not weaken that singleton. The socket is still the lock: the request goes to whoever holds it, and the CLI spawns nothing while an incumbent still answers an admitted route, so reaching the first coordinator never creates a second. Admission is decided in exactly one place — `ipcRouteLifecycleAdmission` in `transport/rpc/operational-catalog.ts`, derived from each route's own `requiresRunningLifecycle` and consumed inside `ensure` rather than restated by callers — so the client cannot disagree one file over with the server that enforces it.

## 9. Naming and Subdivision Policy (full)

The `.claude/rules/design-philosophy.md` §7 summarizes load-bearing naming rules. The full policy with rejected anti-patterns and exception rationale lives here.

### 9.1 Forbidden filenames (content-blank)

`helpers.ts`, `helper.ts`, `utils.ts`, `shared.ts`, `shared-utils.ts` — names that describe nothing about what the file holds. They invite "anything that fits" and accumulate unrelated logic. Enforced by `tests/invariants/architecture-boundary.test.ts` as a structural pattern check (any file under `src/` with such a name fails the invariant).

### 9.2 Allowed filenames (scope-bound)

Discipline is on _content/size_, not _name_:

- `index.ts` — conventional entry/orchestrator for a cohesive component dir. Allowed at any depth. Don't use it as a barrel that re-exports everything; it's the public surface, not a hiding mechanism.
- `types.ts` — type vocabulary for the parent dir. Allowed at any depth; the directory provides scope. If unrelated types accumulate, MUST split.
- Domain canonicals like `events.ts`, `reducer.ts`, `projections.ts`, `read-queries.ts`, `paths.ts`, `errors.ts`, `contracts.ts`, `protocol.ts`, `client.ts`, `server.ts` — the directory provides scope (`kb/contracts.ts` ≠ `coordinator/contracts.ts`).
- Domain-prefixed siblings like `exec-types.ts`, `manifest-types.ts`, `driver-types.ts` — the prefix declares scope independent of dir.

### 9.3 Magnet vs registry

When a file holds a _typed-identifier registry_ (HTTP status codes, POSIX errno, `CoralSetupError` documented codes), accumulation is the _correct_ shape — that is what a canonical registry looks like. Don't split it per-domain just because the codes name domain things; the codes are wire-level identifiers, not domain logic.

The magnet anti-pattern only applies when a file absorbs _unrelated logic_ through a content-blank name. **Counter-example we got wrong once**: an early attempt split `runtime/errors.ts` into per-domain catalogs to "avoid magnet" — it created a cycle and proliferated files. The catalog stays as one registry; it is not a magnet, it is a registry.

### 9.4 Filename honesty

A file's name must describe what it actually does, not what its history suggests:

- A "`client.ts`" that doesn't talk to a transport but routes a classified verb is named wrong (real fix: `cli/command-client.ts` → `cli/dispatch.ts`).
- A "`main.ts`" that exports `buildProgram` and isn't the actual process entry is named wrong (`cli/main.ts` → `cli/program.ts`; `bootstrap.ts` IS the entry).
- Redundant scope qualifiers within an already-scoped directory are noise (`cli/read-coral-store.ts` → `cli/read-store.ts`).
- A directory name is a claim of ownership, and it goes false the moment a foreign domain imports the file (`expansion/scope.ts` → `infra/disposable-scope.ts`; `engines/kiwi` and `kb-daemon` were already importing it, so the name asserted an ownership that had not held for some time).

When in doubt, ask: would a reader who never opened this file guess its role from the name alone?

A rename is never only a rename. Every invariant, allowlist, and forbidden-list naming the old path has to move in the same change, because the two failure directions are not symmetric: an allowlist entry that goes stale turns its invariant **red** and gets fixed, while a forbidden-list entry that goes stale stays **green** and silently stops banning anything. The `disposable-scope` move left `architecture-boundary.test.ts` forbidding `expansion/scope.js` — a path that no longer existed — so the one composition helper a KB module is most likely to reach for was banned under a name nothing could match. Prefer matching on resolved import targets over specifier text, and assert that every name in such a list still resolves to a real module.

### 9.5 Re-export discipline

A module's `import { X } from 'A'; export { X };` block creates a _second_ canonical home for `X`. Future contributors then face an ambiguous import path — the same type is reachable from two places, with no rule to pick between them. Both paths stay alive (neither is wrong), and over time grep can no longer tell which is the real home. This is the same anti-pattern as the magnet file (§9.3), one level up: instead of unrelated logic accumulating under a content-blank filename, unrelated _home identities_ accumulate under a module's export surface.

The rule:

- **A module exports only what it owns.** Names defined in the module are exported; names imported from elsewhere stay local to the module's own use.
- **Exception — a directory's `index.ts`** may publish that directory's own internal members as the public surface (e.g., `coordinator/index.ts` publishes coordinator-owned exports). It must not republish a _foreign_ module's exports as its own.
- When a type belongs to a different layer, callers import it from that layer directly. Don't add a re-export "for convenience" — convenience is exactly what dilutes the canonical home.

**Counter-example we got wrong once**: `runtime/ports.ts` accumulated a re-export block aliasing nine port primitives (`TimePort`, `StoragePort`, `EnvPort`, …) from `infra/port-types.ts`. The module's actual responsibility is _runtime composition_ (`Runtime`, `ProcessPort`, `IdPort`, `RuntimeObserver`); the re-export block turned it into a _second_ canonical home for the primitives. Imports across the codebase split between the two paths with no consistent rule, and `runtime/ports.ts`'s identity blurred. The fix is to delete the re-export block — primitives must be imported from `infra/port-types.ts` directly.

The pattern to look for: any non-`index.ts` module that contains both `import { … } from '…'` and `export { … }` of the same names. That is always either an `index.ts` re-publishing its own directory (allowed), a re-export aggregator (delete it), or a typedef-rename like `export type Y = X` (allowed — it's a new name, not a second home for the old one).

### 9.6 Subdivision triggers

Promote an implicit prefix cluster to an explicit subdirectory when:

1. ≥4 sibling files share a prefix and form a cohesive component (one bounded responsibility split into facets), AND
2. The cohesion is real (each file owns a distinct facet of the same component; the prefix isn't just "files involved in the same general topic"), AND
3. The shared prefix becomes redundant under the subdir (`community-detection.ts` → `community/detection.ts` reads identically).

When subdividing:

- Strip the now-redundant prefix from each file.
- If one file is the orchestrator/public API, name it `<subdir>/index.ts`.
- If the cluster has no single orchestrator, all files are siblings under the subdir.

Counts: 3 files = borderline (subdivide only if cohesion is unmistakable and the cluster is bounded). 2 files = no.

### 9.7 Subdivision rejection (cases where subdividing makes the tree worse)

- `infra/` is the canonical low-level dump by design; subdividing into `infra/paths/`, `infra/errors/`, etc. creates competing canonical homes inside a layer that should stay flat.
  - **Exception**: `infra/path/` is permitted as a cohesive path-composition component (7 files: `coordinator`, `engine`, `index`, `kb-runtime`, `provider-proxy`, `root`, `store`). The exception applies to components where the directory name names a clear internal concept and the file count justifies a subdir; it does NOT permit `infra/utils/`, `infra/helpers/`, or other content-blank groupings.
- The three Journal-stream domains (`jobs`, `discuss`, `workflow`) share a _minimum_ shape — `events.ts` and `read-queries.ts` at the domain root, plus `event-describers.ts` for cause-ref rendering. Beyond that minimum, each domain adds files to fit its own complexity, not a forced template:
  - `projections.ts` exists when the domain projects events to SQL tables (jobs/discuss/workflow).
  - `reducer.ts` exists only when the domain reconstructs in-memory state from events (currently only `discuss/`). Domains that project directly to SQL don't need a separate pure reducer.
  - `paths.ts` exists when the domain owns filesystem paths.
    Don't manufacture files just to mirror discuss's shape across domains that don't have the same concerns.
- "Pure label" subdirs (e.g., grouping unrelated files into `gateway/` or `io/` because they "feel related") add navigation cost without scope clarity.

### 9.8 Lifecycle/process-flow naming

When a directory owns a pipeline, name files for the stage they sit at so the directory reads top-down as the request flow. Example: `cli/` reads `bootstrap → program → commands/ → flags → parse → classify → dispatch → format → emit → follow`. Each filename answers "what stage am I at?" without ambiguity.

### 9.9 Discipline is content/size, not name

When a file _does_ drift (unrelated logic absorbed, file grows large, cohesion lost), the response is to split it, not to invent a new mechanical naming rule. Per-file line-count caps were a rewrite-time scaffold and were removed once the rewrite landed; growth discipline now lives in code review.

## 10. Boot Eras and Runtime Health Components

0.7.1 split backend boot into three sequential eras. The current shape keeps KB in a separate KB daemon and leaves only a parent-side health component in Era III. That separation is load-bearing: a flat boot would push KB's variable init time onto the CLI's critical path, and a parent-owned KB init would blur daemon readiness with KB runtime readiness.

### 10.1 Why three eras

Era I (Kernel) and Era II (Recovery) are sequenced because their outputs are prerequisites for everything that follows: the IPC socket must be bound and the Journal must be at-head before the CLI can do anything useful, and recovery must finish before live work can be admitted without colliding with in-flight reconcile decisions. Era III (Runtime Health Components) is parallel/fire-and-forget because these components are _observers/consumers_ of kernel/recovery state, not contributors to it. Making KB block the kernel was a 0.7.0 mistake that turned a transient KB failure into a multi-minute CLI hang.

### 10.2 Why RuntimeComponent as a health contract, not a bespoke branch

Before 0.7.1, KB boot lived inline in `coordinator/index.ts` with ad-hoc retry counters and a custom `KbStatus` accessor. The separated design keeps execution in the KB daemon and keeps parent visibility in a small `RuntimeComponent` contract:

- A phase machine (`initializing → online | degraded | offline`) replaces ad-hoc booleans.
- A registry owns registration, init/dispose dispatch, status listing, and `/health` projection.
- KB request error envelopes (`kb_initializing`, `kb_offline`, `kb_disabled`) are produced by the KB daemon request/supervisor path, not by the parent health registry.
- Enforced by invariants (`runtime-component-contract-singleton`, `kb-daemon-error-codes`, `lifecycle-phase-monotonic`, `abort-signal-threading`, `no-kb-status-accessors`) so future components cannot drift.

### 10.3 Why CLI readiness waits stop at Era II

See [Supervisor recovery](./architecture.md#supervisor-recovery) for coordinator readiness wait rules. Extending readiness waits for a slow KB initialization would conflate "daemon won't start" with "KB daemon runtime not ready" — two failures with different remediation. Runtime health components surface state through `/health`, while KB callers receive `503 kb_initializing | kb_offline` from the KB daemon request path.

### 10.4 Why AbortSignal as the cancellation primitive

`assertStartupStillActive` + `StartupInterruptedError` (the 0.6.x model) was a manual cooperative-cancellation discipline that every author had to remember. `AbortSignal` is platform-standard, threaded through Node APIs (timers, fetch, child_process), and integrates with `await` chains via `signal.throwIfAborted()`.

A subtle gotcha drove a memo: `state.startupAbort?.abort('shutdown')` (string reason) loses the `name: 'AbortError'` discriminator on the thrown reason — Node throws the bare string. Always call `abort()` with no arguments so a real `DOMException` with `name === 'AbortError'` propagates. Enforced by `abort-signal-threading`.

### 10.5 Discuss is not a RuntimeComponent (deliberately)

Discuss startup recovery reconciles owned jobs and attaches sessions without resuming the discussion loop. Failed settlement uses recovery quarantine and exact retry, rather than a discussion health phase machine. Forcing it into that machine would create dead states (`degraded` and `offline` that mean nothing). Discuss startup recovery stays in Era II; only daemon-visible health surfaces with meaningful phase transitions should register as runtime components.

## 11. Value Semantics and Local Abstraction

The naming policy says every concept has one canonical home. The same rule applies inside values: every state must have one canonical representation, and every mutation intent must be explicit at the boundary where it matters.

The elegant shape is not "no optional fields anywhere". Ingress formats, persistence rows, and third-party adapters naturally carry optional fields. The rule is stricter and more useful: **optional raw shape stops at ingress; domain code receives canonical meaning**.

### 11.1 Boundary normalization

Transport, CLI, provider, and persistence adapters may receive loose shapes such as `string | undefined | null`. They are responsible for normalizing those shapes before crossing into domain logic:

- `undefined` means the field was absent from the incoming shape.
- `null` means the caller intentionally supplied "none" when the contract allows it.
- Empty strings for identifiers, references, paths, tokens, and continuity handles are not silently meaningful. Reject them at ingress or convert them to an explicit domain variant.
- Domain code should prefer non-empty identifier/ref types, explicit `null`, or discriminated update variants over truthy string checks.

This keeps `if (conversationRef)` out of core logic. A reader should see the domain meaning directly: "set this ref", "clear this ref", "preserve the current ref", or "no ref exists".

### 11.2 Patch is not state

State records describe the durable fact. Patch/update records describe caller intent. Do not use one object shape for both.

For state, absence is just absence:

```ts
type ConversationState = {
  jobId: JobId;
  binding: ProviderBindingEnvelope;
  conversationRef: ConversationRef | null;
};
```

For mutation, preserve/set/clear are different verbs and should be modeled as different variants:

```ts
type ConversationRefPatch =
  | { kind: 'preserve' }
  | { kind: 'set'; conversationRef: ConversationRef }
  | { kind: 'clear' };
```

Avoid encoding those three meanings with `conversationRef?: string | null` inside domain code. That shape is acceptable at an API boundary, but the boundary should immediately parse it into the canonical patch vocabulary.

The practical test: if code needs to ask whether `undefined` means "leave unchanged", "field was absent", "clear this value", or "unknown", the shape is doing too many jobs.

### 11.3 Truthiness is not domain semantics

Truthiness is acceptable for booleans and process-local flags. It is not acceptable as the semantic test for domain identifiers, references, paths, tokens, or provider continuity fields.

Prefer explicit tests:

- `value !== undefined` for "caller supplied a field".
- `value !== null` for "the nullable domain value exists".
- `value.length > 0` only at validation/normalization boundaries.
- A parsed/branded domain type when non-empty identity is required repeatedly.

This prevents accidental behavior differences between empty strings, absent fields, and explicit clears. It also makes simplification safer: removing a `Boolean(x ?? y)` expression is only mechanical when the normalized types already say what empty values mean.

### 11.4 Local helpers are allowed when they name repeated meaning

The "no manufactured abstractions" rule is about avoiding orphan surfaces and shared dumping grounds. It is not a ban on same-file structure.

Within one file, an unexported helper or constant is appropriate when all of these hold:

1. The repeated code is the same invariant, fallback state, transition, or boundary rule.
2. The helper name says the domain concept, not the implementation trick.
3. The helper stays local and unexported.
4. The helper removes cognitive load without creating a second canonical home.

Examples of acceptable local abstraction:

- A repeated initial state literal becomes `retentionDiscardAttemptState(...)`.
- A repeated comparison rule becomes `waiterTargetReached(...)`.
- A repeated async cleanup boundary becomes a local `runWith...` only when the boundary itself is the concept.

Examples to reject:

- Extracting a one-line property access just to shorten a caller.
- Moving local repetition into `helpers.ts`, `utils.ts`, or a cross-domain convenience module.
- Exporting a helper before another file actually owns the same concept.

Single-use helpers are rare but allowed when the name exposes a domain concept that the inline code hides. They are not allowed merely to make the code look flatter.

### 11.5 `return await` marks an async boundary

`return await` is not a formatting preference. It changes where rejection is observed and when `finally` runs relative to the returned promise. Use it only when that boundary is load-bearing:

- A surrounding `catch` translates or wraps the rejection.
- A surrounding `finally` must run after the returned promise settles, such as lock release, lifecycle finalization, or recorder cleanup.
- The function deliberately owns the async boundary for ordering or cleanup.

Otherwise return the promise directly. If a function's contract requires a fulfilled `Promise<void>` for an immediate path, `Promise.resolve()` is acceptable; if the code needs microtask deferral or to capture synchronous throws into a promise chain, make that intent visible in the surrounding structure.

The review test: deleting `await` must not change catch/finally behavior, lock lifetime, error shape, or caller-observable settlement ordering. If it would, keep it.

### 11.6 The broader rule: ingress is noisy, core is canonical

Coral has several authority boundaries: Journal events, Corpus files, provider streams, CLI input, IPC/HTTP transport, and runtime ports. Each boundary may be noisy because it talks to users, files, processes, or external tools. The core should not inherit that noise.

The pattern is:

1. Accept loose external shape at the edge.
2. Normalize once, close to the edge.
3. Pass canonical domain values inward.
4. Express mutation intent as variants, not overloaded optionals.
5. Keep local helpers near the concept they name.

This mirrors the larger architecture: authorities stay distinct, canonical homes stay singular, and composition happens at explicit seams instead of through convenient ambiguity.

## 12. Shutdown Without an Operator

[`design-philosophy`](../.claude/rules/design-philosophy.md) §12 states the constraint: nobody is on the machine where the failure happens, so a state that waits for a person is a hang. The mechanics of the shutdown ledger, the two remainder owners, and the remainder record are in [`docs/architecture.md`](architecture.md) ("Shutdown settlement and what the process leaves"). This section records why they have that shape, because each was argued against a plausible alternative and the alternatives will be proposed again.

### 12.1 Why a provider-proxy lifecycle fatal takes handoff

The shutdown mode is not a property of _why_ the coordinator exits but of _whether this coordinator may execute destruction on its own judgement_. Hard mode's exclusive acts in `buildHardShutdownConsequences` (`src/coordinator/shutdown.ts`) — reaping every live set, terminating every child, marking crashed jobs — are judgements. A fatal raised through `retireFatal` (`src/coordinator/services/provider-proxy-recovery-policy.ts`) into `onProviderProxyLifecycleFatal` (`src/coordinator/composition/execution-assembly.ts`) withdraws that coordinator's authority to make those judgements. Handoff releases control for the successor and independent enforcers. Unknown `set-inheritance`, `containment-proof`, and `capsule-redemption` rejections instead retain local ownership under the [hold contract](./architecture.md#containment-evidence-and-reclamation).

The remaining unclassified rejections that still become fatal are exactly `disappearance-terminalization`, `role-control`, `capsule-retirement` outside the foreign-capsule seam, `disappearance-consumer`, and `representation-abandonment-consumer`. The terminalization producer retries `ProviderOperationAtomicTerminalizationError` because it carries atomic retry-safety proof; arbitrary rejections do not carry that proof. Role control retries its typed availability/teardown incidents. The delivery consumers retry typed operational failures, including a closed mutation set. Foreign-capsule retirement retries any rejection through its bounded retirement/abandonment owner. Typed invariant failures, malformed producer results, identity disagreement, and forwarded fatal incidents remain fatal; definitive remote refusals remain fatal except the explicitly classified availability/teardown and eligible grant-refusal cases in the hold contract. These residual rejection policies are unchanged by the exact-capsule extension; it does not claim that every unknown producer failure is retry-safe.

Fatal precedence applies to the active shutdown single flight, not only to the call that starts it: the lifecycle records the fatal reason and incident before returning the existing promise, aborts any hard consequence already in flight, and switches remaining mode-specific work to handoff. The retained reason and incidents survive boundary retries, so an automatic retry cannot resurrect the earlier hard reason or omit the fatal obligation.

### 12.2 Why holding authority is the blocker, not the safe default

On Linux, a coordinator may retire its silent parent supervisor after the heartbeat lapse with TERM, followed by KILL after the grace period. Each signal requires unchanged `process.ppid` and a fresh incarnation probe matching the captured parent; an unknown identity never authorizes delivery. The remaining check-to-signal PID-reuse race is owner-accepted, as it is for inherited-child retirement. On macOS, incarnation evidence does not authorize parent signalling: a permanently wedged parent can keep the launch lock indefinitely. Its live child re-publishes a visible parent-silence hold and retries cooperation or confirmed absence; automatic convergence is not guaranteed. Child-owned admission identity lasts through discovery replacement until child exit, so simultaneous predecessors remain recoverable. Diagnostic status never supplies launch or signal authority.

Refusing to exit until every obligation is proved discharged looks conservative. It is the opposite, because after exit every obligation already has an owner that does not need a successor coordinator to arrive: a proxy set has its guardian’s and reaper’s armed enforcers, bound by the [containment evidence and reclamation](architecture.md#containment-evidence-and-reclamation) contract — `consumeHolderObservation` in `createArmedEnforcer` (`src/provider-proxy/enforcement.ts`) observes the holder, renews on `alive`, and on `absent` tears down through `reapRecordedContainment`; a durably published child has the runtime record `publishWrapperSpawned` (`src/coordinator/live/durable-transport.ts`) committed and `runStartupRecovery`'s adoption path, while its already-running wrapper finalizer enforces containment until that successor arrives; a provider operation has its saga row through `ProviderOperationReconciler` (`src/coordinator/services/provider-operation-reconciler.ts`). Custody by an enforcer is evidence, not a third remainder owner. Every one of those mechanisms is gated on this process being _gone_. The enforcer renews while its holder is alive, so a coordinator that holds authority because it cannot prove discharge is the thing preventing discharge; the bound socket makes `waitForSocketRelease` (`src/transport/ipc/ensure.ts`) throw instead of spawning a successor, so the one party that could redeem the set is kept away. Releasing and exiting loses what a `kill -9` would have lost anyway, and loses less than holding, because holding also loses every cleanup that would have succeeded. The record is what makes the release honest: it says which obligations exited unproved.

### 12.3 Why there is no wake surface, no race over generations, and no hold watchdog

Three mechanisms were designed before the hold model was understood and were deliberately not built: a generation-bearing surface that wakes held sets, a `Promise.race` over hold generations so a waiter never sees its promise replaced, and a watchdog on hold attempts. All three serve a waiter, and after 12.1 and the ledger change **no waiter exists**: the only hold producer is the authority-release boundary's own declined prepare or commit (`buildAuthorityReleaseBoundary.hold` in `src/coordinator/shutdown.ts`, reached through `declinedTransfer` in `src/obligation/settlement.ts`), and no ordinary obligation can hold — every one is `process-exit` or `successor-recovery` and every pass reaches the boundary. The only generation that matters is the reattachment window's own attempt token, which exports no promise, so "a waiter never sees its promise replaced" holds trivially. Building the wake surface anyway would have been an abstraction for a population of zero, and the watchdog would have been a second bound on a hold the ledger already bounds at `BOUNDARY_TRANSFER_ATTEMPT_LIMIT` (`src/obligation/settlement.ts`).

### 12.4 Why the remainder record is keyed by `label` and lives at a new address

The remainder is diagnostic: it names whatever the ledger left, so a closed subject enum would need extending for every obligation the ledger ever gains. The ledger's own `label` is the identity it already carries for every obligation, so the record is keyed by it. Its versioned filename follows the `HANDOFF_CAPSULE_FILENAME` precedent (`src/provider-proxy/handoff-capsule-discovery.ts`): a generation admitted by address, invisible to any reader whose selector predates it, so the mixed-window answer for an older CLI is "nothing". The version constant is the single owner of that address — `SHUTDOWN_REMAINDER_RECORD_NAME` is derived from it rather than written out a second time, which is §10's rule that the generation needs one owner beside the schema. This is [`design-philosophy`](../.claude/rules/design-philosophy.md) §10's rule that a shape which cannot stay additive is a new generation at a new address.

### 12.5 Why the remainder record is written inline, with no helper process

The record is one synchronous `writeAtomicSync` on the coordinator thread, from the same finalizer that then withdraws the discovery record. An earlier draft delegated it to a separate helper executable to bound a filesystem stall. The measured stall class is the explicit journal commit wait entered by `fdatasync` or directory sync; `writeAtomicDurableSyncNode` (`src/runtime/real.ts`) enters it at both calls. Dropping those durability calls does help: `writeAtomicSyncNode` still opens and renames, and the following `removeBackendInfoIfOwner` (`src/infra/backend-discovery.ts`) still reads and unlinks on the same journaled device, but those operations join the running transaction without asking the kernel to wait for its commit. The requirement the record carries is ordering — say what you left before withdrawing the address — not survival of a power cut, across which every obligation the record names has been discharged by the same cut. The writer creates the run directory before calling `writeAtomicSync`, which intentionally does not create it. A helper would add a fifth released executable through `scripts/build-server.mjs`, and `strictBundleManifestSchema` (`src/infra/bundle-manifest.ts`) is `.strict()` over a closed set of hash fields, so adding one makes an older build's reader reject the manifest — §10 violated without buying the required property. Ordering is free inline. The unbounded withdrawal that remains is recorded in [`docs/todo/discovery-withdrawal-is-unbounded-on-the-exit-path.md`](todo/discovery-withdrawal-is-unbounded-on-the-exit-path.md).

### 12.6 Why discuss commit refusal is not a drain-facing error

`SESSION_SHUTTING_DOWN` (`src/discuss/shell/errors.ts`) is an internal commit disposition. `commitDecision`
(`src/discuss/shell/persistence.ts`) returns it when an already-running discuss turn reaches its write after
`clearAllDiscuss` has aborted the live controller, and `runFollowUpTurns`
(`src/discuss/shell/flow/followup.ts`) treats it as an exit from the in-flight loop. It is not the response to a
new request made during a drain.

That distinction is structural. `runShutdownSequence` (`src/coordinator/shutdown.ts`) enters `draining` before
shutdown obligations run, and `operationalRouteSpecs` (`src/transport/rpc/operational-catalog.ts`) admits no
discuss route. Both transports therefore return `lifecycleRefusalResult`
(`src/transport/lifecycle-refusal.ts`) before a new discuss request reaches `commitDecision`. A prior change
gave `session_shutting_down` its own remediation and HTTP/exit mapping on the premise that a new bid and a new
status read could diverge during hard shutdown. The premise was false, so those operator-facing additions were
removed. The internal code remains because it closes a different, reachable race; its existence is not a
reason to recreate the wire mapping.

### 12.7 Why representation release is bounded by the slot

A production log contained 72,641 one-second `containment-retry` warnings over more than 28 hours, and the
retry returned after restart. That established that a process-local delivery loop could be reconstructed from
durable provider-operation state indefinitely. The bound therefore belongs to the representation slot, not to
one delivery attempt: `#beginRepresentationRelease`
(`src/coordinator/services/provider-proxy-set/index.ts`) arms one settlement deadline even when a delivery
never settles, and expiry removes the slot as `released-undischarged`. Delivery may retry while the slot
exists; it may not keep capacity after the bound.

Disappearance and abandonment have different durable owners. A successor re-observes disappearance from the
surviving provider-operation row and current containment evidence under the [containment evidence and reclamation](architecture.md#containment-evidence-and-reclamation) contract, so storing an old disappearance notice
would turn an observation into stale authority. Abandonment is a decision and cannot be reconstructed that
way; its durable control intent remains open in
[`representation-release-notice-as-a-durable-phase`](todo/representation-release-notice-as-a-durable-phase.md).
The rejected alternative wrote a current-writer operator-disposition row and called its reconciliation a
successor, but the current writer never selected that row and the later reader retired the row without
terminalizing the operation. It was accounting, not an exit.

Late delivery outcomes are fenced at their one entry point. `#representationReleaseSinks`
(`src/coordinator/services/provider-proxy-set/index.ts`) checks that the slot identity is still current before
any evidence, retry, or fatal sink runs. The slot-identity clause is load-bearing: without it a late retry can
arm a timer for a slot whose teardown will never clear it, and a late fatal can recreate disposition state for
a slot already removed. Do not duplicate that check in the private sinks or remove it as redundant.

## 13. Upgrade Succession and Store Epoch Closure

### 13.1 Why version preference grants no shutdown authority

A newer installed build is a preferred future coordinator, but only the serving coordinator and its obligation owners can say whether their work may move. A contender observing health cannot safely infer that from `activeJobs`: admission may race its observation, and a live carrier may have no projected status row. `createSuccessionReconciler` in `src/coordinator/succession/reconciler/index.ts` therefore gathers owner dispositions against the exact target capability declaration and admission revision. `decideLegacyShutdown` in `src/coordinator/composition/job-control.ts` refuses an unnegotiated IPC shutdown. Administrative HTTP shutdown retains its separate authenticated route. This keeps a shipped contender's refusal from becoming permission to kill accepted work.

### 13.2 Why intent outlives a contender, but a pause does not

A pending upgrade must progress after the session-start contender exits, including when no later hook or CLI call arrives. `compareAndSwapUpgradeIntent` in `src/infra/upgrade-intent.ts` stores the selected target, blocker, retry condition, and completion evidence outside the store epochs. A capable incumbent reconciles when obligations change; a detached waiter handles a legacy incumbent's verified natural retirement. Neither needs to keep admission restricted while a blocker runs. `LaunchCoordinator.beginSuccessionCommitWindow` in `src/coordinator/live/admission.ts` fences only the short commit attempt and accounts for all attempts in one rolling budget. Guaranteeing a replacement deadline by cancelling an endless job would add authority the upgrade request does not have.

### 13.3 Why closure and result retention are separate proofs

Process absence does not prove a completed result is dispensable; unreadable bytes do not prove a process is absent. `settleSupersededEpochClosures` in `src/coordinator/services/recovery/epoch-closure.ts` composes owner custody and execution discharge, while `JobLocationIndex.resultsReleased` in `src/jobs/location-index.ts` proves a separately readable result exists for every ended execution of each certified job, with no pending or open admission. Both receipts live outside the epoch directory and use its full lineage key, so deletion cannot erase its own proof and numeric epoch reuse cannot borrow another epoch's proof. Unknown custody receives `unrecoverable-retained` and remains visible while another epoch serves. The store performs the gated sweep; it does not enumerate domain work or infer a loss from an open failure.

### 13.4 Why historical jobs keep their original address

Copying old rows into a new schema would change event ownership and still would not carry their processes. The multi-execution format changes the store fingerprint and opens a new epoch, leaving pre-change jobs historical. `JobLocationIndex` binds ids to their originating epoch and retains complete results per execution outside it. Current-format retained sources use current execution hydration; frozen fingerprint-specific readers alone decode pre-change single-terminal streams and old result paths. Unknown fingerprints remain unreadable. External `JobTerminal` and location records stay additive-only so a shipped older build can preserve evidence it cannot interpret from the new Journal. Admission invalidates old result certificates before a later request commits, preventing an older latest-terminal view from releasing active work. Wait selections carry exact epoch/request-sequence evidence beside the progress cursor; sequences from different epochs have no shared order.

### 13.5 Why a provider host changes controller but never build

A running provider host cannot be relaunched without losing its turn, so an upgrade moves the authority to control it rather than the host. The host's build stays immutable provenance: it is what its processes run, from the installed plugin root that spawned it. The controller build is a separate, mutable fact the host records beside each recovery grant (`createControllerBuildLedger` in `src/provider-proxy/controller-succession.ts`). Folding the two together is what made every cross-build controller look like an impostor.

Coral never copies its own bundle into its state directory; a build is reachable only through its install. Recovery validates the recorded root against its manifest and follows the existing unavailable-build path if validation fails. Roots recorded by older builds remain ordinary validation candidates.

The incumbent authorizes exactly one successor build per attempt, and only after the host holds the recovery grant that the successor will redeem (`authorizeControllerTransfer` in `src/coordinator/live/provider-proxy/set-authority.ts`). The incumbent gives up control only at commit, once the writer is parked, and reclaims it through its own grant if the commit fails, so a failed attempt always leaves one controller. The successor installs its own grant only after it serves (`createProviderHostTransfer` in `src/coordinator/succession/provider-host-transfer.ts`), so a successor that dies before serving leaves the incumbent's grant intact.

A host that predates the transfer methods, a successor that does not declare the host control generation, or a job the saga does not describe returns `blocking` rather than a guess. That keeps the deferred path for anything the protocol cannot prove, and it is why the answer is decided per host rather than per build.

## 14. Failure Domains as Cgroup Leaves

Coral’s survival boundaries must align with the memory killer’s kill boundary. A shared leaf lets one memory-pressure kill remove both a coordinator and the carriers meant to survive it. One intended leaf per failure domain must keep those losses separate without changing job failure states. Placement cannot replace subject-bound custody or signal authorization; the authorized recursive scope and absence obligations are defined by the [containment evidence and reclamation](architecture.md#containment-evidence-and-reclamation) contract.

Payload entry must be attempted before spawn, and refusal must preserve ordinary spawning. Reclamation and absence must satisfy the [containment evidence and reclamation](architecture.md#containment-evidence-and-reclamation) contract, including its entry-proof requirement and fallback limits. Cgroup v2 does not migrate existing memory charges when a process moves; Coral cannot run placement code inside a provider before exec. For placed execution, a Coral custodian must enter first so the provider and its descendants inherit the intended leaf, including descendants that later create their own session or process group. See `enterPayloadDomain` in `src/infra/failure-domain.ts`.

Systemd access belongs only at namespace-root acquisition, not at each payload launch: provider environments lack the user bus. The namespace needs one delegated scope; leaf operations must stay beneath that inherited root. Non-placement must preserve ordinary spawning so an unavailable isolation facility does not become an admission gate or an indefinite hold. Linux payload OOM adjustment remains best effort even without placement. See `acquireFailureDomainRoot` in `src/infra/failure-domain.ts`.

## 15. Cross-References

- Current shape and ownership matrix: [`docs/architecture.md`](architecture.md)
- Module map: [`docs/core-modules.md`](core-modules.md)
- Build pipeline: [`docs/build-system.md`](build-system.md)
- Discuss-domain design: [`docs/discuss.md`](discuss.md)
- HOW system: [`docs/methodology.md`](methodology.md)
- Hooks: [`docs/hooks.md`](hooks.md)
- Skills: [`docs/skills.md`](skills.md)
- Configuration / env vars: [`docs/configuration.md`](configuration.md)
- Rules / principles: [`.claude/rules/design-philosophy.md`](../.claude/rules/design-philosophy.md), [`.claude/rules/conventions.md`](../.claude/rules/conventions.md)
