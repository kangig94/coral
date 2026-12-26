# Hooks

Hooks provide automatic context injection, backend warm-start, compaction recovery, KB reminders, CLI path resolution, prompt-mode Ralph looping, and flavor-aware self-gating.

## Overview

Hook registration is split per client, each `plugin.json` pointing at its own file: `clients/hooks/claude.json` (Claude Code — the full set below, via `.claude-plugin/plugin.json` `"hooks": "./hooks/claude.json"`), `clients/hooks/codex.json` (Codex — the same set minus `hud-auto-update`, the `SubagentStart`/`SubagentStop` scripts, and the `PreToolUse(Monitor)` tracker, via `.codex-plugin/plugin.json` `"hooks": "./hooks/codex.json"`), and `clients/hooks/copilot.json` (Copilot CLI — the same set minus `hud-auto-update`, the `PreToolUse(Monitor)` tracker, and the compaction plus subagent hooks, via `.github/plugin/plugin.json` `"hooks": "./hooks/copilot.json"`; see the contract deltas below for the registration-shape differences). The hook scripts themselves are shared; `codex.json` invokes them through Codex's native `${PLUGIN_ROOT}`, while `claude.json` and `copilot.json` use `${CLAUDE_PLUGIN_ROOT}`. (Codex and Copilot both export `CLAUDE_PLUGIN_ROOT`/`CLAUDE_PLUGIN_DATA` as OOTB compat aliases of their native plugin-root variables, so the shared scripts — which read `CLAUDE_PLUGIN_ROOT` internally — run unchanged under all three clients.) Coral uses these Claude Code hook events:

| Event                      | Scripts                                                                                 | Purpose                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `SessionStart` (`*`)       | `session-start.mjs`, `coral-start.mjs`, `kb-start.mjs`, `hud-auto-update.mjs`          | Inject guidelines, Coral tooling and KB, spawn the backend daemon, refresh HUD  |
| `SessionStart` (`compact`) | `kb-promote-gate.mjs`, `post-compact.mjs`                                               | Restore KB/promotion guidance and recover active jobs after compaction           |
| `SubagentStart`            | `subagent-start.mjs`, `coral-start.mjs`, `kb-start.mjs`                                | Inject subagent guidelines, Coral tooling and KB                                 |
| `PreCompact`               | `pre-compact.mjs`                                                                       | Snapshot active jobs before compaction                                           |
| `UserPromptSubmit`         | `kb-promote-gate.mjs`, `ralph-loop.mjs`, `coral-skill-vars.mjs`                          | KB flags, Ralph loop state, skill vars                                           |
| `PreToolUse` (`Skill`)     | `kb-promote-gate.mjs`, `ralph-loop.mjs`, `coral-skill-vars.mjs`                         | Same state setup for skill-initiated flows                                       |
| `PreToolUse` (`Bash`)      | `bash-rewrite.mjs`                                                                      | Put `coral-cli` on PATH, default session owner, track background work        |
| `PreToolUse` (`Monitor`)   | `monitor-track.mjs`                                                                     | Wrap the Monitor command for lifecycle tracking (skips ws + persistent monitors) |
| `PostToolUseFailure`       | `kb-lookup-reminder.mjs`                                                                | KB reminder on explicit tool failures                                            |
| `PostToolUse` (`Bash`)     | `kb-lookup-reminder.mjs`                                                                | KB reminder on silent-failure command output                                     |
| `Stop`                     | `ralph-loop.mjs`, `kb-promote-gate.mjs`, `session-job-guard.mjs`                        | Looping, KB promotion, and waiting for session jobs                                 |

All hook scripts are Node.js ESM files that read JSON from stdin, write JSON to stdout, and fail open. `claude.json` also names one module under `modules`, which Claude Code loads into the session instead of running as a command: see [Job-wait mod](#job-wait-mod).

**Launch and timeout.** On Windows, starting a process under heavy load can take several seconds even when the script itself needs milliseconds, so every hook has a 15-second timeout. It is headroom for process startup, not a budget for script work. `claude.json` also uses the `args` form, which starts Node directly instead of through a shell (Git Bash on Windows when it is installed). That form needs Claude Code 2.1.139 or later; older builds have not been tested. `session-start.mjs` is the exception: it spawns the backend, whose environment Codex jobs inherit, and Git Bash puts tools such as `grep` and `sed` on that `PATH`. Hooks started without a shell also look for `git` in the Git for Windows installation, because it may be missing from the Windows `PATH`.

## Copilot CLI contract deltas

Copilot reuses Claude Code's hook vocabulary, but six details differ. All were verified against Copilot CLI 1.0.78.

Coral's start guidance requires Copilot CLI 1.0.89 or later because it arrives in separate `additionalContext` payloads and earlier versions keep only the last one ([Copilot CLI issue #3589](https://github.com/github/copilot-cli/issues/3589)).

**Manifest precedence.** Copilot resolves `.github/plugin/plugin.json` before `.claude-plugin/plugin.json` (and never reads `.codex-plugin/`). That is the only reason Copilot loads `copilot.json` rather than Claude's `claude.json` — deleting `clients/.github/plugin/` would silently hand Copilot the Claude registration.

**Output envelope.** Claude Code and Codex namespace per-event fields under `hookSpecificOutput`. Copilot is _split_, and the split was A/B-verified in both directions: it reads `additionalContext` only at the **top level** (a wrapped one never reaches the model), but reads `permissionDecision` / `permissionDecisionReason` / `updatedInput` only **inside the envelope** (a flat `updatedInput` never rewrites the command). Hook scripts therefore emit one canonical Claude-shaped payload through `writeHookOutput()` (`clients/hooks/lib/hook-utils.mjs`), which hoists exactly the fields listed in `COPILOT_HOISTED_FIELDS` and leaves the rest enveloped. Already-flat shapes pass through untouched: Copilot honors Stop-hook `decision: 'block'` with `reason` in exactly Claude's form (verified — a blocked turn continues with `reason` as its instruction), so the ralph loop and the KB Stop gate work unchanged. A new enveloped field is top-level-only until proven otherwise — add it to `COPILOT_HOISTED_FIELDS` only after an A/B check.

**Event names.** Copilot fires both its native camelCase event (`sessionStart`) and the PascalCase Claude alias (`SessionStart`) for the same underlying event, so registering both would run every hook twice. `copilot.json` registers only the PascalCase names — which additionally makes Copilot deliver Claude's snake_case payload (`session_id`, `tool_name`, `tool_input`), the shape the shared scripts already parse.

**Matchers and tool names.** Under PascalCase events Copilot maps its native tool names onto Claude's where an equivalent exists (`bash` → `Bash`, `view` → `Read`), but `skill` has no alias and stays lowercase — hence `PreToolUse` matches `skill`, not `Skill`. `Monitor` is Claude-only and is omitted. `SessionStart` matchers are _not_ filtered (a `compact` matcher fires on every session start), so `copilot.json` keeps one unmatched `SessionStart` group containing `session-start.mjs`, `coral-start.mjs`, and `kb-start.mjs`.

**Skill field values.** `tool_input.skill` carries the _bare_ skill name under Copilot (`ralph`), not `coral:ralph`; Copilot namespaces it only when two installed plugins ship the same skill name. `isCoralSkillField()` / `isKbSkillField()` accept the bare form **only** when the host is Copilot — on Claude and Codex a bare `plan` is a user's own skill of that name, and matching it would fire Coral's hooks for a skill Coral does not own.

**Agents.** Copilot discovers a plugin's `agents/` directory even when the manifest omits the key, and exposes each as `coral:<name>` — the same identifier the skills spawn — so `agents` is declared rather than suppressed in `clients/.github/plugin/plugin.json`. Backend-only agents (`workflow-literal`, `persona-generator`) become visible as a side effect; both are harmless to spawn. **Caveat**: because Copilot fires no `SubagentStart` (see "Compact recovery and subagent inject are Claude/Codex-only" below), a `coral:*` subagent on Copilot runs **without** Coral's inject bundle, so neither `CORAL_METHODS` (`clients/hooks/coral-skill-vars.mjs`, `clients/hooks/lib/inject-render.mjs`) nor `CORAL_PROJECT` resolves inside it. Every agent that reads its methodology from `CORAL_METHODS/` — `architect`, `critic`, `debugger`, `gap-finder`, `scanner`, `resolver` — is therefore spawnable but methodology-degraded there. Declaring `agents` restores _spawn-ability_, not full parity. The `coral-cli` job path is unaffected: `src/providers/inject.ts` substitutes the same aliases for provider-run agents.

Host detection lives in `hostKind()` and keys on `COPILOT_PLUGIN_ROOT`, not `COPILOT_CLI`: Copilot exports `COPILOT_CLI` into _every_ shell it spawns, so it leaks into unrelated child processes, while `COPILOT_PLUGIN_ROOT` is set only for plugin hook invocations.

### Compact recovery and subagent inject are Claude/Codex-only

`copilot.json` registers neither `PreCompact` nor the compact-recovery scripts. Copilot emits `sessionStart` only with `source` `startup`/`resume`/`new` — it never re-emits a session start after compaction — so `post-compact.mjs` could never run in the session that compacted. Registering it on the unmatched `SessionStart` group would instead have run it on _every_ session start, where it consumes and **deletes** the first snapshot it finds; snapshots are keyed by project, not by session or host, so a Copilot session start would silently destroy the pending compact recovery of a concurrent Claude Code or Codex session in the same project. Until Copilot exposes a post-compaction signal, Coral does not participate in compaction there.

The subagent events are dropped for the same reason: Copilot fires `SubagentStop` (payload carries `agent_id`, `agent_type`, `last_assistant_message`) but **not** `SubagentStart`, so `subagent-start.mjs` could never inject and `subagent-track.mjs` would only ever remove a marker nothing created. Registering `SubagentStop` alone would be a no-op, so `copilot.json` drops both — matching `codex.json`. The practical consequence is that Copilot subagents do not receive Coral's inject bundle, and subagent work is not represented in the live-work registry that defers the Stop-time KB gate.

## Hook Self-Gating

All shipped hook entrypoints run `exitIfChildProcess()` first and then apply the flavor gate. `exitIfChildProcess()` suppresses Coral child-process reentry. The flavor gate compares `CORAL_FLAVOR` (unset => `prod`) with the hook bundle's own `bridge/manifest.json` flavor and exits `0` whenever the bundle should not act. This is what allows marketplace prod hooks and locally registered dev hooks to coexist without cross-firing. An unrecognized `CORAL_FLAVOR` also makes every hook inert. Centralizing its accepted-values-and-remedy diagnostic in `session-start.mjs` makes the diagnostic appear once per `SessionStart` event. `SessionStart` also fires on resume and compact, so the diagnostic deliberately repeats while the misconfiguration remains: every Coral hook is still disabled, and the live fault should stay visible.

The HUD auto-update hook adds one more gate: it refreshes the HUD only when `buildFlavor() === 'prod'`, so dev registrations never overwrite the prod HUD.

## Inject bundle (shared guidelines)

The `clients/inject/` directory separates behavioral guidelines, tools, and audience-scoped KB guidance:

| Fragment             | Role                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `core.md`            | Shared behavioral guidelines                                         |
| `review.md`          | How the session that acts on a review judges its findings            |
| `tools.md`           | Path aliases and the live equipped-tools placeholder                 |
| `cli.md`             | The CLI, sandbox guidance, session job wait rule, and running-turn send guidance |
| `orchestrator.md`    | How the top-level session launches project and Coral agents          |
| `kb/common.md`       | KB search and verification guidance                                  |
| `kb/orchestrator.md` | Top-level wiki maintenance and source management |
| `kb/session.md`      | Session-scoped memo, promotion, update, and invalidation guidance    |

Renderers select fragments explicitly for each surface. There is no conditional-block markup inside the Markdown files. Host hooks emit three separate payloads, each subject to the host's 8,000-byte inline-size threshold. The `guidelines` group covers behavior and review, `coral` covers tools and delegation, and `kb` covers the knowledge base. `session-start.mjs` fits startup notices into the space left by the fixed guidelines, and `kb-start.mjs` fits project wiki wake-up text into the space left by the fixed KB guidance. An oversized wake-up is cut on a UTF-8 boundary and ends with a notice naming the full project wiki path.

### Delivery paths

| Surface                                                                  | Mechanism                                                            | When                   |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ---------------------- |
| Host main session                                                        | `session-start.mjs` (guidelines), `coral-start.mjs` (Coral), `kb-start.mjs` (KB and project wiki)    | `SessionStart`         |
| Claude Code native subagent (`Agent` tool)                               | `subagent-start.mjs` (guidelines), `coral-start.mjs` (Coral), `kb-start.mjs` (KB)         | `SubagentStart`        |
| Provider child (`coral-cli codex\|claude`, workflow atoms, discuss jobs) | `jobs/shell/launch.ts` → `applyInjectBundle` → `resolveInjectBundle` | Every job `executeJob` |

Provider children set `CORAL_CHILD=1`, so hooks self-exit and **do not** re-inject. Adapters must not re-resolve the bundle; they consume the pre-merged `request.systemPrompt` (Claude: `--append-system-prompt`; Codex: turn-text prefix — presentation order only, not a separate system channel).

### Placeholders

| Placeholder          | Meaning                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------- |
| `{{CORAL_METHODS}}`  | Absolute `…/methods/` (trailing slash). Always filled from plugin root.                 |
| `{{CORAL_PROJECT}}`  | Project data dir (`~/.coral/projects/{slug}/…`). Left as placeholder if no project cwd. |
| `{{EQUIPPED_TOOLS}}` | Live `/equip` tool list, or empty                                                       |
| `{{SESSION_ID}}`     | Owner session id when known (host KB fragments only)                                    |

Path aliases in `tools.md` teach agents to open `CORAL_METHODS/HOW-*.md` and `CORAL_PROJECT/plans/…` via the resolved absolute paths rather than inventing marketplace/cache paths.

### Fragment composition

| Fragment             | SessionStart (`asOwner: true`) | SubagentStart (`asOwner: false`) | Provider child | KB disabled |
| -------------------- | ------------------------------ | -------------------------------- | -------------- | ----------- |
| `core.md`            | included                       | included                         | included       | included    |
| `review.md`          | included                       | omitted                          | included       | included    |
| `tools.md`           | included                       | included                         | included       | included    |
| `cli.md`             | included                       | included                         | omitted        | included    |
| `orchestrator.md`    | included                       | omitted                          | omitted        | included    |
| `kb/common.md`       | included                       | included                         | omitted        | omitted     |
| `kb/orchestrator.md` | included                       | omitted                          | omitted        | omitted     |
| `kb/session.md`      | included                       | included                         | omitted        | omitted     |

The top-level host session receives review and orchestrator guidance. The orchestrator guidance tells callers to run the printed wait command from the same working directory after launching an agent through `coral-cli`. A provider child is told nothing about the Coral CLI or the KB: it has no hook to resolve `coral-cli`, and CLI and KB work belong to the host session.

### Equipped tools

The `tools.md` fragment's `{{EQUIPPED_TOOLS}}` placeholder lists available agent-facing tools supported by `/equip`. `coral-start.mjs` and provider jobs share the in-process lookup in `clients/hooks/lib/equip-tools.mjs`. Provider jobs supply the results through `ProviderRuntime.equippedTools`.

On Linux, the lookup reads `/proc/self/mountinfo` once per scan and uses the longest matching mount point. It checks local PATH candidates in order, skipping network and unknown filesystems and stopping at any symlink along a candidate's path. When no eligible PATH executable is found, it checks the standard installation directly regardless of the mount classification. For Codebase Memory this is `~/.local/bin/codebase-memory-mcp`, which is the only candidate on hosts without mount information, including macOS. On Windows the lookup looks for `codebase-memory-mcp.exe`. It adds the Windows installer's directory, `%LOCALAPPDATA%\Programs\codebase-memory-mcp`, after the PATH entries and skips every candidate that is not on the system drive, because probing a mapped drive can block on its server. The standard installation is checked last, as on the other platforms. When the list is empty, the placeholder is stripped.

### Skill path vars

`coral-skill-vars.mjs` still injects short `CORAL_PROJECT:` / `CORAL_METHODS:` lines on skill-related `UserPromptSubmit` / `PreToolUse(Skill)` for host skill protocols. Those aliases are also present in `tools.md` for every inject surface above, so provider children and Claude-native subagents do not depend on the skill hook.

## SessionStart

`session-start.mjs` renders the `guidelines` group (`core.md` and `review.md`), adds the session header, and fits backend startup, migration, and project-ignore notices into its remaining budget. `coral-start.mjs` renders the `coral` group (`tools.md` with equipped tools, `cli.md`, and `orchestrator.md`). `kb-start.mjs` renders the `kb` group and fits the project wiki wake-up into its remaining budget when a project source is available. Each hook has its own 8,000-byte `additionalContext` limit, and the payloads work in any order.

KB wake-up reads no runtime database. `readProjectScopedWakeUp()` reads the project wiki directly from the configured Markdown KB root and fails open with `null` on missing or malformed content. An owner session without a project source still receives the fixed KB contract; only the wake-up is omitted. The separate PreCompact snapshot hook mirrors the canonical store path as `~/.coral/gen2/data/store/store.db` or `~/.coral/gen2/data-dev/store/store.db`; it validates the installed fingerprint before opening that projection read-only.

Hook SQLite access goes through the supported Node runtime's built-in `node:sqlite` module. Missing or unreadable snapshot data fails open instead of breaking hook startup.

It also:

- adds `Bash(coral-cli *)` permission to `settings.json` under the Claude config directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`); the permission is user-wide, not per project
- runs the [project-ignore maintenance](#project-ignore-maintenance) described below
- refreshes the HUD only for prod builds; `hud-auto-update.mjs` exits early for dev flavor even if the hook is registered locally

## Project-ignore maintenance

### Purpose and boundary

Project-ignore maintenance keeps Coral's project link out of tracked ignore files while removing only exact Coral legacy entries. It runs for each valid project SessionStart and through `/coral:init-project`. `CORAL_AUTO_SYMLINK` controls only whether SessionStart requests creation of `.claude/coral`; migration and maintenance of an existing link do not depend on it.

The fallback arena at `~/.coral/staging/project-ignore` holds durability evidence and transient run directories. When Coral may use the repository's common Git directory, `coral/staging/project-ignore` beneath that directory provides same-filesystem staging for atomic replacement. Run `git rev-parse --git-common-dir` in the project to resolve that repository path.

### Ignore-rule migration

Coral retracts the exact legacy `.claude/coral` entry from the Git-root `.gitignore` and the exact `coral` entry from an existing project `.claude/.gitignore`. When a link exists or creation is requested, Coral first publishes one literal-escaped, project-anchored rule in `.git/info/exclude`, then places the link, then retracts the legacy rules. The leading slash is load-bearing: a gitignore pattern without one matches at any depth below the file carrying it, so the same literal in the repository-wide exclude file would hide every `coral` path in the repository.

The personal exclude keeps Coral's rule out of the working tree. The old working-tree placement could be overridden by a later `!coral` in the same file because the last matching pattern wins within that precedence level. After migration, a working-tree `.gitignore` still has higher precedence than `.git/info/exclude`, so a deliberate working-tree negation can override Coral's personal rule.

### Symlink preconditions

Coral observes `.claude` before `.claude/coral` and never creates the parent. When creation is requested, a missing `.claude` refuses with `claude-directory-missing`; a file, symlink, or other non-directory refuses with `claude-directory-invalid`. Both paths leave the link, ignore files, parent, and target untouched. With a real parent, Coral prepares the selected `~/.coral/projects` or `~/.coral/projects-dev` target and refuses any structural conflict before publishing `.git/info/exclude`.

### Refusals and recovery

The maintainer writes remedies to stderr before its result JSON on stdout. Retryable failures are attempted again at the next SessionStart; persistent structural refusals require the named repair. For a repository-arena conflict, run `git rev-parse --git-common-dir` in the project and repair the named `coral/...` component beneath the path it prints. A timeout, empty result, or unreadable result should be retried in a new session and reported with the diagnostic if it recurs.

### Durability evidence and quarantine

Before publishing an ignore artifact or symlink, Coral writes a mode-`0600` marker named `.durability-<sha256>.pending` in `~/.coral/staging/project-ignore`. A later run reconciles retained valid markers before planning new work. Owned directories, including both arenas and their run directories, are normalized to mode `0700`.

Evidence whose filename and decoded target do not agree is moved to `~/.coral/staging/project-ignore/quarantine/`. Quarantined evidence is inspect-only: Coral preserves it indefinitely, never retries it, and never acts on a target it might contain. There is no automatic cleanup or clearing command.

## Backend Warm-start

`clients/hooks/session-start.mjs` launches a detached bundled namespace supervisor attempt on every valid SessionStart invocation. The supervisor tries the kernel released `run/namespace-supervisor.v1.lock` and may exit without starting a child. When it admits a child, it keeps that exact child under heartbeat supervision and stays alive while an upgrade request waits for a shipped incumbent to retire. Later invocations may start a fresh supervisor after clean release. The hook does not decide upgrade policy or signal an incumbent; startup failures remain nonfatal to session start.

## Compact Recovery

Compaction recovery uses three hooks:

- `kb-promote-gate.mjs` restores memo-review and KB-promotion guidance
- `pre-compact.mjs` snapshots recent jobs for the current project from `projection_jobs` before compaction
- `post-compact.mjs` reads that snapshot and tells the user how to recover work

`post-compact.mjs` now describes recovery in CLI terms:

- pending jobs: `coral-cli jobs wait <job-id...> --all` for a batch
- terminal jobs without inline artifacts: `coral-cli jobs wait <job> --embed`
- missing or unreadable job state: do not rerun `jobs wait` unless a verified artifact path exists

`jobs wait` maps terminal outcomes before considering siblings: failed, aborted, and faulted jobs map to `1`; `provider_exit` maps to its normalized child code; and `completed` maps to `0`. A default wait returns after its first poll with a new terminal result. A batch with `--all` keeps collecting the outstanding jobs and preserves the first failed result in request order for its exit code. A continuation names any collection work still outstanding. Exit `75` is also a nonterminal waiting outcome when the CLI prints a resume command. Run a printed continuation or wait remediation command exactly. It includes `--cursor` when a cursor is available. A terminal block instead names any remaining job IDs directly. A terminal `provider_exit` whose child exited `75` also legitimately exits `75`; when no siblings remain it prints terminal output and no resume command. A nonterminal `interrupted` line may also appear, reporting that a job's carrier was observed absent while the job is still nonterminal: the subscription stays open and the exit code stays pending, so it is informational only, never one of the exit-code outcomes above. Only the journal ends a job. It is emitted today only for durable-CLI jobs, the one carrier class whose absence local evidence can establish.

Implementation notes:

- snapshots are written under the project temp directory (`/tmp/claude-<uid>/coral/<project-slug>/hooks/active-jobs-*.json`)
- terminal recovery uses `~/.coral/exports/jobs/<jobId>/executions/<n>/result.md` in prod or `~/.coral/exports-dev/jobs/<jobId>/executions/<n>/result.md` in dev; terminal snapshot rows require a valid execution ordinal, and recovery rejects a result path unless it resolves to that job and execution's canonical path. An ended execution is included only if its result exists
- `<os-tmpdir>/coral-jobs/<jobId>/` contains live scratch artifacts such as stdout/stderr/intermediates only
- the pre-compaction hook reads the current-generation store and checks local result artifacts without launching the CLI or running handoff routing

The terminal header identifies the outcome and includes usage details when available. Read the durable artifact from `Result path: <path>` when printed. If the artifact is unavailable, use `coral-cli jobs detail <id> --full` to read the retained result. `--embed` can also display an inline preview.

## SubagentStart

Two different “subagent” concepts must not be mixed:

| Kind                        | What it is                                                       | Inject path                                                          |
| --------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| Claude Code native subagent | Host `Agent` tool spawn                                          | `SubagentStart` → `subagent-start.mjs`, `coral-start.mjs`, `kb-start.mjs`              |
| Coral provider agent        | `coral-cli codex\|claude <agent>`, workflow atom, discuss worker | **No hooks** (`CORAL_CHILD=1`); `applyInjectBundle` in the job shell |

For a Claude Code native subagent, `subagent-start.mjs` emits `core.md` from `guidelines`, and `coral-start.mjs` emits `tools.md` with equipped tools and `cli.md` from `coral`. With KB enabled, `kb-start.mjs` emits `kb/common.md` and `kb/session.md`. The KB hook omits `kb/orchestrator.md` and does not resolve a project source or read a project wake-up for subagents; its session guidance only needs the parent's session id for memo scope. `subagent-track.mjs` records live markers for Ralph / promote-gate deferral; it does not inject text.

## UserPromptSubmit and PreToolUse

These hooks set up runtime state for KB-producing skills and prompt-mode Ralph:

- `kb-promote-gate.mjs` creates session-scoped KB activity flags
- `ralph-loop.mjs` creates or updates the prompt-loop state file
- `coral-skill-vars.mjs` injects short `CORAL_PROJECT` / `CORAL_METHODS` lines for host skill flows (aliases also live in `inject/tools.md` for all inject surfaces)
- `bash-rewrite.mjs` prefixes Bash commands invoking `coral-cli` in command position with `export PATH='<plugin root>/bridge':"$PATH"`, so the shell resolves `coral-cli` to the active plugin's executable CLI bundle. The original command text stays byte-identical after the prefix. It preserves the harness timeout and wraps `run_in_background` commands so they record start / liveness / exit in the live-work registry (`lib/live-work-registry.mjs`). Heredoc bodies never count as command positions for PATH or wait detection.

### Bash rewrite permissions

On every host, `bash-rewrite.mjs` emits `permissionDecision: "allow"` only when the **original** command is Coral-only: every top-level segment is a literal `coral-cli` invocation, a plain `cd <path>`, or a literal `timeout N` or `timeout --preserve-status N` (also with `gtimeout`) wrapping a Coral wait. The duration must be a literal number with an optional `s`, `m`, `h`, or `d` suffix. Segments are separated by `;`, `&&`, `||`, `|`, `&`, or newlines outside quotes. Only `CORAL_OWNER` assignment prefixes are accepted; `PATH`, `NODE_OPTIONS`, and every other assignment prefix prevent auto-approval. Coral segments allow only output fd duplication (`2>&1`, `1>&2`, `>&2`, or `N>&M`), output redirection to `/dev/null` (such as `>/dev/null`, `2>/dev/null`, `&>/dev/null`, or `>>/dev/null`), and quoted-delimiter heredoc input. A `cd <path>` segment allows no redirection. File redirections (`> file`, `>> file`, `< file`) and process substitution prevent auto-approval. Heredoc bodies and terminators are excluded from classification only when the delimiter is quoted, including `<<'WORD'`, `<<"WORD"`, partially quoted or backslash-escaped delimiters, and their `<<-` tab-stripping forms. These bodies may contain arbitrary shell-looking text. An unquoted heredoc always prevents auto-approval because Bash expands its body; its body still never counts as a command position for PATH or wait detection. Command substitution, backticks, grouping, malformed quoting, unterminated heredocs, and unsupported expansions fail closed for auto-approval. NUL bytes and ill-formed Unicode also prevent auto-approval because encoding or Bash input handling can change their bytes. This is a conservative shell subset, not a full Bash parser.

Thus `cd "/x y" && coral-cli jobs wait abc --embed` and a background `coral-cli jobs wait a` auto-approve. `coral-cli jobs list; rm -rf ~`, `coral-cli jobs list | sh`, `sleep 5 && coral-cli jobs wait a`, and background `npm test` do not. On Claude Code and Copilot, their applicable PATH/owner prefix and background wrapper still appear in `hookSpecificOutput.updatedInput`, with both permission decision fields omitted. A `cat <<EOF` whose only Coral text is in the body receives no PATH or wait rewrite; if backgrounded, it still receives tracking.

Host support for decision-free rewrites differs:

| Host | Evidence and behavior |
| ---- | --------------------- |
| Claude Code | Measured with `claude -p` on 2.1.302: enveloped `updatedInput` applies without a decision, then normal permission rules evaluate the **rewritten** command. An allow rule matching only the original command does not grant permission. |
| Codex | Codex 0.159.1 accepts `updatedInput` only together with `permissionDecision: "allow"`. Only the Codex Bash registration passes `--codex-requires-allow`. A Coral-only command that needs rewriting keeps its rewrite and gets allow; every other command produces no output, with neither rewrite nor decision. Mixed commands therefore lose the bridge PATH prefix and use normal executable resolution and permission checks. Codex `exec_command` has no `run_in_background`, so background tracking is not lost. The installed binary contains `PreToolUse hook returned updatedInput without permissionDecision:allow`; local source revision `315195492c80fdade38e917c18f9584efd599304`, `codex-rs/hooks/src/engine/output_parser.rs`, independently confirms the restriction. Their exact revision equivalence is unverified. |
| Copilot CLI | A/B checks on 1.0.78 verify that `updatedInput` must remain **inside** `hookSpecificOutput`; `writeHookOutput` and `COPILOT_HOISTED_FIELDS` preserve this. An isolated probe of the published 1.0.78 native hook processor with enveloped `updatedInput` and no decision returned the rewritten command in `argMutations`, with no allowed tool-call IDs, denials, or ask requests. This verifies mutation acceptance independently of approval in the native processor; a full authenticated CLI execution was not tested. |

## Failure-aware KB Reminder

`clients/hooks/kb-lookup-reminder.mjs` covers two cases:

- `PostToolUseFailure`: explicit non-zero tool exits
- `PostToolUse` on Bash: silent failures where the shell command returned zero but emitted known failure patterns

In both cases the hook injects additional KB lookup guidance without blocking the session.

## Stop Hooks

Two stop-time guards can block session exit:

- `ralph-loop.mjs` re-injects the stored prompt when prompt-mode Ralph should continue
- `kb-promote-gate.mjs` forces a memo review / promotion pass for KB-producing sessions

These hooks coexist because Claude Code can honor multiple `decision: "block"` responses during the same stop cycle.

## Node.js ESM Conventions

Hook scripts follow the same shape:

```javascript
import { exitIfChildProcess, exitIfWrongFlavor } from './lib/hook-utils.mjs';
import { readFileSync } from 'node:fs';

exitIfChildProcess();
exitIfWrongFlavor();

try {
  const input = JSON.parse(readFileSync('/dev/stdin', 'utf8'));
  const output = {
    /* hook result */
  };
  process.stdout.write(JSON.stringify(output) + '\n');
} catch {
  process.exit(0);
}
```

Rules:

- use ESM (`.mjs`, `import`)
- read stdin JSON
- write machine-readable JSON to stdout
- fail open on any exception
- avoid external runtime dependencies except documented hook-local fallbacks such as the read-only `better-sqlite3` corpus snapshot reader

## Job-wait mod

`clients/hooks/job-wait-mod.mjs` waits on Coral jobs launched from the main conversation as native Claude Code background tasks, so their end arrives as an ordinary task-notification. Only `claude.json` names it, so Codex and Copilot sessions are unaffected.

The mod needs Claude Code 2.1.286 or later. `claude plugin validate clients` passes on 2.1.286, 2.1.325, and 2.1.345. On 2.1.285 it fails because `prompt.compose` is not an event there. How an older build treats the rest of `claude.json` has not been measured.

Claude Code runs the module where there is no Node and no DOM. It can import plugin files that need neither, such as `lib/coral-invocation.mjs`, and reaches everything else through the engine interface `$`. `claude plugin validate clients` checks it. Claude Code skips a hook that throws and continues with the rest of the chain. Anything the hook did before it threw stays done, and the [session job guard](#session-job-guard) remains the fallback for a live job without a wait.

### What the mod tracks

The mod tracks each `(jobId, execution)` pair, because `jobs send` starts a new execution under the same job id. A launch counts only when the output carries the launch header (`Provider job …` or `Workflow …`) or the launch's own lead line directly above the wait command. The same wait command under a refusal or in `jobs detail` is not a launch. A launch line that is shown again for an execution already waited for or already collected starts nothing.

A terminal block that names the execution settles it, but only if the model was shown the block or ran a wait for that job. A block that is only in the saved file of an output too long to show, or in the output file of a background command that was no wait for the job, does not settle it. Launches are read from the saved output as well.

A successful `jobs release` or `jobs abort` in the main conversation removes the job from tracking. The command must stand in command position and print its success line for the job: `Job <id> released; it continues running.`, `Aborted jobs: <ids>`, or `Stop requested for jobs: <ids>`. If a running wait of the mod covers the job, the mod stops that wait, which sends no notification, and immediately starts another for its remaining jobs. If the wait ended before it could be stopped, its notification is dropped unless it reports something else. An aborted job that is still stopping has no wait any more, so the session job guard can ask for one if the turn ends first.

### When a wait starts

| Moment | What the mod does |
| ------ | ----------------- |
| A Bash result shows a launch | Records the execution and adds a short note to the result |
| The model's next step ends (`turn.step`) | Leaves the jobs that step waits for, releases, or aborts itself. Starts one `coral-cli jobs wait <ids...> --all` per project root for the rest |
| The turn ends first (`classic.Stop`) | Starts the waits that are still missing |
| The turn ends without a Stop, in an API error or a refusal (`turn.complete`, every reason except `aborted`) | Starts the waits that are still missing |
| The person interrupts the turn (`turn.complete` with `aborted`) | Keeps the jobs for the next turn, because Claude Code refuses background work until the person sends input (measured on 2.1.325 and 2.1.345; 2.1.286 does not refuse it) |
| The conversation ends, including `/clear` (`session.end`) | Forgets every job |

One `coral-cli jobs list --json` call, bounded to five seconds, supplies the project roots. A job it does not list joins the session directory's group, and a failed lookup puts all jobs in one group. Each wait names at most 128 jobs, the CLI batch limit.

A job counts as covered while the model waits for it: in the foreground during that step, or in a background Bash or Monitor command until that task ends or the model stops it. A task stopped with `TaskStop` sends no notification, so the mod takes its jobs back as soon as the stop succeeds and waits for them from the next step. The wait must stand in command position; a quoted or commented one does not count. A bounded wait that returns without the result, such as `timeout --preserve-status 100 coral-cli jobs wait <id>`, does not settle the job, so the mod takes it over at the next step that does not wait for it.

Launches by a subagent and calls by other plugins are ignored. The mod is inert under `CORAL_CHILD=1` and when `CORAL_FLAVOR` selects the other bundle, like the hook scripts.

### When a wait ends

Only a notification that reports an end counts. A notice about a command that is still running, such as one that appears to wait for input, is delivered and changes nothing.

- **Results the model already collected.** The mod drops a wait's notification only when the wait's own output has a terminal block for each of its jobs and the model has already received every one of those blocks. An unreadable output, a missing block, or a block without an execution means delivery. The person sees a `Prompt dropped by a hook` line.
- **A Stop was allowed while the wait was live.** The notification of its end is always delivered, even if the wait ends while the Stop hooks still run, because Ralph and the KB promotion gate defer on live background work and rely on its end to wake the session.
- **Interrupted.** A wait that exits `75` with a printed continuation is started again with exactly that command. A continuation is run only when it matches the closed `jobs wait` grammar and names no job outside the original wait. A wait that Claude Code stopped at its background time limit is started again for the jobs without a terminal block. The mod asks for two hours, the longest limit Claude Code allows by default. The model is told only if the interrupted output holds something new.
- **Interrupted repeatedly.** After five resumes of one wait the mod stops, delivers the notification, and gives the model the command to run.
- **Anything else** is delivered unchanged and is never started again.

### When a wait cannot start

The model is told once why, and is given the command to run itself. The note arrives with its next request, or as a Stop block when the turn is ending. After an API error or a refusal it waits for the next turn. If Claude Code refuses the note, the mod keeps the jobs and tries again at the next boundary.

Some headless sessions stop background commands at the final response, which Claude Code reports as `backgroundEndsWithFinalResponse`. No notification can follow there, so the mod stops that wait, treats the start as refused, and starts no more waits in that session. The session job guard then blocks as it would without the mod. This is tested against a fake host only: `claude -p` on 2.1.325 and 2.1.345 did not set the field and waited for the background task.

### Guidance

While active, the mod adds a `session` section to the system prompt through `prompt.compose`. It says that launches are waited on automatically, that the model may still wait in the foreground for results it needs now, and that it must not start another background wait for the same jobs. The fragments under `clients/inject/` do not mention the mod, so a session without it keeps the existing guidance.

### Permissions and sandbox

A mod's own `$.tool.call` opens no dialog. Measured on 2.1.345, it runs under an `ask` rule and past a deny rule. The mod therefore asks `$.tool.check` about the exact call first and runs it only on `allow`. On `ask` or `deny` the model is told to run the wait itself, under the session's normal permission handling. The mod registers no `tool.check` hook, so it never changes a verdict.

`session-start.mjs` installs a user-wide `Bash(coral-cli *)` allow rule. With that rule the verdict was `allow` on 2.1.286, 2.1.325, and 2.1.345 in the default, `dontAsk`, and `plan` modes, and with the sandbox enabled. An `ask` or deny rule of the person or organization takes precedence over it. In the first session with a new configuration, measured on 2.1.345, the rule takes effect a few seconds after the session starts. Until then the verdict is `ask`.

- `PreToolUse` hooks run on the mod's call. `bash-rewrite.mjs` therefore supplies the bridge PATH, `CORAL_OWNER`, and live-work tracking, as for the model's own commands. `$.tool.check` runs no such hook, so the automatic approval in `bash-rewrite.mjs` does not affect the verdict.
- The wait sets `dangerouslyDisableSandbox: true`, because the Coral CLI does not work inside the sandbox.

## Session job guard

`bash-rewrite.mjs` defaults `CORAL_OWNER` to the hook's `session_id` for commands invoking `coral-cli`, preserving an already-set value. It also records each Coral wait command in the session's live-work registry. Wait detection matches `coral-cli jobs wait`. It also recognizes a literal `timeout N` or `timeout --preserve-status N` (also with `gtimeout`) prefix.

`session-job-guard.mjs` runs on Stop for Claude, Codex, and Copilot. It queries `coral-cli jobs list --mine --unwaited --json` with the session owner and the plugin bridge on PATH, with a two-second subprocess timeout. Rows with missing or malformed job IDs or execution ordinals are filtered; valid rows still participate. A nonempty valid result blocks the stop with `coral-cli jobs wait <ids>`, with `--all` for several jobs and separate commands above the CLI batch limit. Each wait admits each job's latest execution when it runs. Empty results, missing session ids, query errors, and timeouts allow the stop. All hosts receive flat `{ decision: "block", reason }` output through `writeHookOutput`.

On Claude Code, the [job-wait mod](#job-wait-mod) adds `coral_waited_executions` to the Stop input: the `{ jobId, execution }` pairs whose wait it started during this Stop. The guard leaves out rows that match both fields, because a wait that has just started may not be attached to the coordinator when the guard asks. An older execution of the same job does not match.

The registry records the blocked set of `(jobId, execution)` pairs. A repeated Stop whose valid rows are all in that set passes, regardless of ordering or omitted members, so ignoring one reminder cannot trap the session. Any new job or execution blocks once with a fresh wait command, including a queued continuation after its predecessor was released or while an old wait remains attached. A Coral wait command clears the previous block marker.

`jobs list --mine` lists live jobs whose launch environment matches `CORAL_OWNER`. `--unwaited` excludes executions with an active wait stream or release. Snapshots observe without registering attention. Wait counts and releases apply to the selected execution, and a new request rearms attention even while queued. An older wait cannot hide or detach its successor. A wait initially unable to read its job registers attention when polling first admits an execution, and releases that registration when the stream closes. The query never starts a coordinator, and with none running prints `[]`. Human job lists mark released jobs, except a list answered from the stored journal because the coordinator did not answer in time, which says so on stderr. Only when the user explicitly asks to leave a job unattended, use `coral-cli jobs release <job-id>`; release neither stops nor aborts a job, and the exemption disappears when the coordinator restarts.
