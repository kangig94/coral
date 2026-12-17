// Per-session live-work registry — tracks BOTH subagents and backgrounded
// Bash/Monitor work under ONE session directory, so the Stop-hook readers
// (ralph-loop, kb-promote-gate) ask a single question: is any work still live?
//
// Layout `<sandboxTmp>/coral-work/<projectSlug>/<sessionId>/`:
//   subagents/<agentId>       empty marker; SubagentStart creates it, SubagentStop
//                             removes it. Liveness = the subagent transcript's mtime
//                             within SUBAGENT_WINDOW_MS (fallback: marker mtime).
//                             Subagents are harness-spawned, so there is no in-process
//                             lock we can make them hold — mtime activity is the only
//                             backstop for a SubagentStop that never fired.
//   bg/<id>.launched          the PreToolUse launch record (written before the command runs).
//   bg/<id>.started           the injected wrapper's runtime-start mark.
//   bg/<id>.pslock            PowerShell owns an exclusive Windows file handle,
//                             released by the OS even if the shell is killed.
//   bg/<id>.lock              the wrapper holds an exclusive flock on it for its whole
//                             lifetime and touches it periodically. Liveness = the lock
//                             is still held (`flock -n`), with an mtime-window fallback
//                             where flock(1) is absent. The kernel releases the lock on
//                             ANY death including SIGKILL, so crash detection needs no trap.
//   bg/<id>.exited.<code>     the wrapper's EXIT trap: terminal record carrying $?.
//
// The root is the sandbox-WRITABLE scratch dir (plugin-paths.sandboxTmpDir), NOT
// /tmp/coral — that is read-only inside the command sandbox, and the bg markers
// are written by the wrapper from *inside* the sandbox. Subagent markers are
// hook-written (outside), but live under the same root so one readdir answers the
// whole question and the tree relocates as a unit if the root ever moves.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { claudeConfigDir, isValidSessionId, STANDING_PROBE_ERRNOS } from './hook-utils.mjs';
import { bashPath, claudeProjectSlug, projectPathKey, sandboxTmpDir } from './plugin-paths.mjs';

const WORK_DIR = 'coral-work';
const SUBAGENTS_DIR = 'subagents';
const BG_DIR = 'bg';
const SUBAGENT_WINDOW_MS = 60 * 60_000; // 60 min without transcript activity ⇒ presumed dead
const BG_MTIME_WINDOW_MS = 30_000; // flock-absent fallback: no heartbeat within 30s ⇒ dead
const BG_CLEANUP_TTL_MS = 60 * 60_000; // prune terminal/dead bg entries older than this
// `flock -n` never blocks on the lock, so this bounds the fork itself, not the wait. A hook has no event loop
// to interrupt a synchronous child with, so an unbounded one here stalls the hook — and a stalled hook is a
// stalled Claude Code turn.
const LOCK_PROBE_TIMEOUT_MS = 1_000;
// The per-probe bound does not bound the sweep: this loop visits every locked task, so N wedged tasks cost
// N × LOCK_PROBE_TIMEOUT_MS against the Stop hook's own 5s budget. Once this much has been spent, the rest are
// left unprobed — and therefore left alone, since not knowing is not grounds for pruning. The deadline check
// below reserves one `LOCK_PROBE_TIMEOUT_MS` of headroom before this line, so a probe that starts just under
// the deadline still finishes inside it: the loop's own wall time stays within this budget rather than this
// budget plus one more full timeout.
const LOCK_PROBE_SWEEP_BUDGET_MS = 2_000;

function sessionRoot(projectDir, sessionId) {
  return join(sandboxTmpDir(), WORK_DIR, projectPathKey(projectDir), sessionId);
}

function subagentsPath(projectDir, sessionId) {
  return join(sessionRoot(projectDir, sessionId), SUBAGENTS_DIR);
}

function bgPath(projectDir, sessionId) {
  return join(sessionRoot(projectDir, sessionId), BG_DIR);
}

const JOB_GUARD_FILE = 'job-guard.json';

function readJobGuard(projectDir, sessionId) {
  try {
    return JSON.parse(readFileSync(join(sessionRoot(projectDir, sessionId), JOB_GUARD_FILE), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

function writeJobGuard(projectDir, sessionId, state) {
  const root = sessionRoot(projectDir, sessionId);
  mkdirSync(root, { recursive: true });
  const path = join(root, JOB_GUARD_FILE);
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state));
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

export function jobGuardAlreadyBlocked(projectDir, sessionId, executions) {
  if (!isValidSessionId(sessionId)) return false;
  const recorded = readJobGuard(projectDir, sessionId).blockedExecutions;
  if (!Array.isArray(recorded)) return false;
  const blocked = new Set(recorded.map(({ jobId, execution }) => `${jobId}:${execution}`));
  return executions.every(({ jobId, execution }) => blocked.has(`${jobId}:${execution}`));
}

export function recordJobGuardBlock(projectDir, sessionId, executions) {
  if (!isValidSessionId(sessionId)) return;
  const state = readJobGuard(projectDir, sessionId);
  writeJobGuard(projectDir, sessionId, {
    ...state,
    blockedAt: Date.now(),
    blockedExecutions: executions.map(({ jobId, execution }) => ({ jobId, execution })),
  });
}

export function recordCoralWait(projectDir, sessionId) {
  if (!isValidSessionId(sessionId)) return;
  writeJobGuard(projectDir, sessionId, { waitedAt: Date.now() });
}

// === Subagent recording (SubagentStart / SubagentStop hooks) ===

// Unconditional — any session may become a ralph/kb reader by the time it stops.
export function recordSubagentStart(projectDir, sessionId, agentId) {
  if (!isValidSessionId(sessionId) || !isValidSessionId(agentId)) return;
  const dir = subagentsPath(projectDir, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, agentId), '');
}

// Idempotent and unconditional — a loop that ended mid-subagent still gets its marker removed.
export function recordSubagentStop(projectDir, sessionId, agentId) {
  if (!isValidSessionId(sessionId) || !isValidSessionId(agentId)) return;
  try {
    unlinkSync(join(subagentsPath(projectDir, sessionId), agentId));
  } catch {}
  pruneEmptyDirs(projectDir, sessionId);
}

// === Background-task recording (writer side) ===

// Called by the PreToolUse hook for a `run_in_background` Bash/Monitor command:
// records the `.launched` marker and returns `{ id, wrapper }` — a shell preamble
// to prepend (as leading statements, before the original command) so the process
// records its own liveness. Returns null on invalid input or a filesystem error,
// in which case the caller leaves the command unwrapped: recording is best-effort
// and must never block the command from running.
export function beginBgTask(projectDir, sessionId) {
  const task = reserveBgTask(projectDir, sessionId);
  return task && { id: task.id, wrapper: bgWrapperPreamble(task.dir, task.id) };
}

export function reserveBgTask(projectDir, sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const id = randomBytes(8).toString('hex');
  try {
    const dir = bgPath(projectDir, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.launched`), '');
    return { id, dir };
  } catch {
    return null;
  }
}

// Shell preamble prepended before the original command. Every step is fail-open —
// a registry-write failure must NEVER block or abort the user's command:
//   - `true > <lock>` first proves the lock file is openable, so the guarded
//     `exec 9>>` runs only when it cannot fatally fail (an exec redirect failure
//     aborts a non-interactive shell). It uses `true` (an ordinary utility), NOT
//     the `:` special built-in — a redirect failure on a special built-in fatally
//     aborts a POSIX shell (dash) even inside an `if` condition, which would kill
//     the very command this guard exists to protect.
//   - the MAIN shell holds the exclusive flock on fd 9, so the kernel releases it
//     the instant the shell dies by ANY means (incl. SIGKILL) — crash-safe
//     liveness with no reliance on the trap.
//   - a heartbeat subshell refreshes the lock mtime for the flock(1)-absent
//     fallback and self-exits when the main shell dies (`kill -0 $$`), so no
//     orphan loop survives a SIGKILL.
//   - the EXIT trap captures `$?` first, then records `.exited.<code>` (exit-code
//     precision only — never the liveness signal).
//   - `|| true` / `2>/dev/null` on the remaining steps keeps them non-fatal even
//     if the invoking shell has `set -e` active.
export function bgWrapperPreamble(bgDir, id) {
  const dir = shSingleQuote(bashPath(bgDir));
  return [
    `__cbg=${dir}`,
    `__cid='${id}'`,
    'mkdir -p "$__cbg" 2>/dev/null || true',
    'if true > "$__cbg/$__cid.lock" 2>/dev/null; then exec 9>>"$__cbg/$__cid.lock"; command -v flock >/dev/null 2>&1 && flock -x 9 || true; fi',
    'true > "$__cbg/$__cid.started" 2>/dev/null',
    '( while kill -0 $$ 2>/dev/null; do touch "$__cbg/$__cid.lock" 2>/dev/null || true; sleep 10; done ) & __chb=$!',
    'trap \'__cc=$?; kill "$__chb" 2>/dev/null; true > "$__cbg/$__cid.exited.$__cc" 2>/dev/null; exit $__cc\' EXIT',
  ].join('; ');
}

function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// === Combined read: is any work of this session still live? ===

/**
 * `{ live, notice }` — whether any subagent OR backgrounded Bash/Monitor task of this session is still live,
 * and text for the caller to surface through its own rendered channel (`writeHookOutput({ systemMessage })`)
 * whenever a registry directory could not be read at all, or a task's liveness could not be settled by a direct
 * check. `notice` is non-null only in those cases: ordinary "no work recorded" and "work is genuinely running" —
 * decided by a direct check, not a fallback — both carry `notice: null`, because neither is a hold anyone needs
 * telling about; a direct check that could not answer and had to fall back to a proxy signal is, regardless of
 * what that fallback then concluded.
 *
 * Prunes dead entries as a side effect on the ordinary path. `transcriptPath` is the Stop hook's own (parent)
 * transcript; the subagents dir is derived from it, with a slug-based fallback when it is absent.
 *
 * The session root is read once, before either subdirectory, because both `subagents/` and `bg/` sit under it:
 * a permissions change on the root fails both child reads identically, and reading each separately would
 * describe one cause as two near-identical warnings. A root failure is reported once, naming both, without
 * touching either child directory — there is nothing a child-level read could learn that the root read has not
 * already refused to say.
 */
export function hasLiveWork(projectDir, sessionId, transcriptPath) {
  if (!isValidSessionId(sessionId)) return { live: false, notice: null };

  const root = sessionRoot(projectDir, sessionId);
  try {
    readdirSync(root);
  } catch (error) {
    if (error?.code === 'ENOENT') return { live: false, notice: null };
    return { live: true, notice: unreadableRegistryNotice(root, error, [SUBAGENTS_DIR, BG_DIR]) };
  }

  // Evaluate both so each kind prunes its own dead markers even when the other
  // is already live.
  const subagent = hasLiveSubagent(projectDir, sessionId, transcriptPath);
  const bg = hasLiveBg(projectDir, sessionId);
  if (!subagent.live && !bg.live) pruneEmptyDirs(projectDir, sessionId);
  return {
    live: subagent.live || bg.live,
    notice: [subagent.notice, bg.notice].filter(Boolean).join(' ') || null,
  };
}

// A missing registry directory is decisive: this kind of work has never been recorded for the session, so
// `readdirSync`'s `ENOENT` means there is nothing live, and both callers below may treat it exactly like an
// empty directory. Any other failure (`EACCES`, `EIO`, ...) is unobserved state, not an observed absence, and
// per the budget-exhaustion path in `hasLiveBg` below, unobserved does not authorize pruning — so it is
// re-thrown, and each caller answers "live" for the same reason that path does: a hook that could not read its
// own registry has not learned that the work is gone.
function tryReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Text for a registry directory this process could not read at all, naming the subdirectory name(s) it covers.
 *
 * `true` is the conservative liveness answer and stays. Every `readdirSync` failure reaching this function is already
 * abnormal (its `ENOENT` case is handled by the caller before this is reached), so there is no errno worth
 * filtering on: whatever the code, the same two facts are true and this says both — the gate holds for now,
 * and if the same code keeps appearing across sessions, nothing here will clear it on its own.
 */
function unreadableRegistryNotice(dir, error, dirNames) {
  const code = error?.code ?? 'an unknown error';
  const scope = dirNames.length > 1 ? `${dirNames.join('/')} under ` : '';
  return (
    `Coral live-work registry: cannot read ${scope}${dir} (${code}); treating this session's work as live, so ` +
    `ralph and kb stay gated. If ${code} keeps happening across sessions, the gate will not clear on its own.`
  );
}

// === Subagent liveness ===

function hasLiveSubagent(projectDir, sessionId, transcriptPath) {
  const dir = subagentsPath(projectDir, sessionId);
  let markers;
  try {
    markers = tryReaddir(dir);
  } catch (error) {
    return { live: true, notice: unreadableRegistryNotice(dir, error, [SUBAGENTS_DIR]) };
  }

  const transcriptsDir = resolveSubagentsDir(projectDir, sessionId, transcriptPath);
  const now = Date.now();
  let live = false;

  for (const agentId of markers) {
    const markerPath = join(dir, agentId);
    if (now - lastActivityMs(transcriptsDir, agentId, markerPath) <= SUBAGENT_WINDOW_MS) {
      live = true;
    } else {
      try {
        unlinkSync(markerPath);
      } catch {}
    }
  }

  return { live, notice: null };
}

// Most-recent activity for a subagent: its transcript mtime, falling back to the
// marker's own mtime when the transcript can't be resolved. Unknown ⇒ 0 (ancient
// ⇒ treated as dead).
function lastActivityMs(transcriptsDir, agentId, markerPath) {
  if (transcriptsDir) {
    try {
      return statSync(join(transcriptsDir, `agent-${agentId}.jsonl`)).mtimeMs;
    } catch {}
  }
  try {
    return statSync(markerPath).mtimeMs;
  } catch {}
  return 0;
}

// Parent transcript `<projects>/<slug>/<sessionId>.jsonl` sits beside the
// subagents dir `<projects>/<slug>/<sessionId>/subagents/`. Deriving from the
// parent path avoids guessing Claude's project-slug munging; the slug fallback
// only runs when the path is unavailable.
function resolveSubagentsDir(projectDir, sessionId, transcriptPath) {
  if (typeof transcriptPath === 'string' && transcriptPath) {
    return join(dirname(transcriptPath), basename(transcriptPath).replace(/\.jsonl$/, ''), 'subagents');
  }
  return join(claudeConfigDir(), 'projects', claudeProjectSlug(projectDir), sessionId, 'subagents');
}

// === Background-task liveness (reconcile) ===

function hasLiveBg(projectDir, sessionId) {
  const dir = bgPath(projectDir, sessionId);
  let entries;
  try {
    entries = tryReaddir(dir);
  } catch (error) {
    return { live: true, notice: unreadableRegistryNotice(dir, error, [BG_DIR]) };
  }

  const tasks = new Map(); // id -> { lock, exited, newestMs }
  for (const name of entries) {
    const parsed = parseBgMarker(name);
    if (!parsed) continue;
    const task = tasks.get(parsed.id) ?? { lock: false, exited: false, newestMs: 0 };
    if (parsed.kind === 'lock' || parsed.kind === 'pslock') task.lock = parsed.kind;
    if (parsed.kind === 'exited') task.exited = true;
    let mtime = 0;
    try {
      mtime = statSync(join(dir, name)).mtimeMs;
    } catch {}
    if (mtime > task.newestMs) task.newestMs = mtime;
    tasks.set(parsed.id, task);
  }

  const now = Date.now();
  const probeDeadline = now + LOCK_PROBE_SWEEP_BUDGET_MS - LOCK_PROBE_TIMEOUT_MS;
  let live = false;
  const uncertain = new Set(); // subset of {'budget', 'probe'}: which way this sweep left a task unobserved
  for (const [id, task] of tasks) {
    if (Date.now() >= probeDeadline) {
      // Out of budget. Every remaining task is treated as live and none is pruned: they were not looked at,
      // and a hook that runs out of time has observed nothing about them.
      live = true;
      uncertain.add('budget');
      break;
    }
    const result = isBgTaskLive(dir, id, task, now);
    if (result.uncertain) uncertain.add(task.lock === 'pslock' ? 'powershell' : 'probe');
    if (result.live) {
      live = true;
    } else if (now - task.newestMs > BG_CLEANUP_TTL_MS) {
      // Dead — keep recent terminals around for exit-code reads, sweep old ones.
      pruneBgTask(dir, id);
    }
  }
  return { live, notice: uncertain.size > 0 ? bgUncertainNotice(dir, uncertain) : null };
}

/**
 * `{ live, uncertain }` for one bg task. `uncertain` is true only when `lockHeld` itself could not decide —
 * everything else here (a clean terminal record, a decisive `lockHeld` answer, a lock file gone from a prune
 * this same staleness rule already justified, or no lock file yet because the wrapper is still starting) is an
 * ordinary, fully-observed outcome and carries `uncertain: false` regardless of which way `live` comes out.
 */
function isBgTaskLive(dir, id, task, now) {
  if (task.exited) return { live: false, uncertain: false }; // clean terminal record present
  if (task.lock === 'pslock') {
    // FileShare.None refuses a read while the PowerShell command is running.
    // Never create a missing file or rely on a PID which may have been reused.
    try {
      closeSync(openSync(join(dir, `${id}.pslock`), 'r'));
      return { live: false, uncertain: false };
    } catch (error) {
      if (error.code === 'EBUSY') return { live: true, uncertain: false };
      if (error.code === 'ENOENT') return { live: now - task.newestMs <= BG_MTIME_WINDOW_MS, uncertain: false };
      return { live: true, uncertain: true };
    }
  }
  if (task.lock) {
    const probe = lockHeld(join(dir, `${id}.lock`));
    if (probe === 'held') return { live: true, uncertain: false }; // flock still held ⇒ process alive
    if (probe === 'free') return { live: false, uncertain: false }; // flock free ⇒ process died/released
    if (probe === 'gone') {
      // Only `pruneBgTask` below ever removes a `.lock` file, and only for a task this same loop already found
      // not live and stale past `BG_CLEANUP_TTL_MS` (well beyond `BG_MTIME_WINDOW_MS`) — so the mtime this call
      // already captured settles it the same way that prune did, with nothing left here to have missed.
      return { live: now - task.newestMs <= BG_MTIME_WINDOW_MS, uncertain: false };
    }
    // 'unusable' (flock cannot be asked here at all, a standing fact) or 'unanswered' (this one attempt failed
    // for a reason the next hook is not bound by) ⇒ the direct check did not happen, so the caller is told so.
    return {
      live: probe === 'unusable' ? now - task.newestMs <= BG_MTIME_WINDOW_MS : true,
      uncertain: true,
    };
  }
  // No lock yet (wrapper still starting): recent activity ⇒ alive.
  return { live: now - task.newestMs <= BG_MTIME_WINDOW_MS, uncertain: false };
}

/**
 * Text for a bg sweep that left at least one task's liveness decided by something other than a direct probe of
 * its lock. `reasons` is a subset of `{'budget', 'probe'}` naming which way(s) that happened this call: `'budget'`
 * is `hasLiveBg`'s own per-sweep deadline ending the loop before every locked task was asked; `'probe'` is
 * `lockHeld` answering with a fact about `flock` itself rather than about the lock (unusable here, or one
 * attempt that did not answer at all).
 */
function bgUncertainNotice(dir, reasons) {
  const parts = [];
  if (reasons.has('budget')) {
    parts.push(
      'its per-sweep probe budget ran out before every background task lock could be asked, so the remaining ' +
        'task(s) were left unchecked and are treated as live',
    );
  }
  if (reasons.has('probe')) {
    parts.push(
      "at least one background task's lock could not be asked directly (flock was unusable here, or one " +
        'attempt did not answer), so its liveness fell back to a heartbeat timestamp instead',
    );
  }
  if (reasons.has('powershell')) {
    parts.push('a PowerShell background lock could not be checked. Coral is treating the task as live until the next check');
  }
  return (
    `Coral live-work registry: under ${dir}, ${parts.join('; and ')}. If this keeps happening across sessions, ` +
    `it will not resolve on its own.`
  );
}

function parseBgMarker(name) {
  for (const kind of ['launched', 'started', 'lock', 'pslock']) {
    const suffix = `.${kind}`;
    if (name.endsWith(suffix)) return { id: name.slice(0, -suffix.length), kind };
  }
  const exited = name.match(/^(.+)\.exited\.-?\d+$/);
  if (exited) return { id: exited[1], kind: 'exited' };
  return null;
}

// Probe whether an exclusive flock on `lockPath` is still held. Namespace-agnostic (inode-based), so it works
// across the command-sandbox boundary where a pid probe would not. Five answers: 'held' (alive), 'free' (dead,
// a real probe of an existing file found it released), 'gone' (the file was already gone when asked), 'unusable'
// (flock cannot be asked here at all, a standing fact about this machine), or 'unanswered' (this one attempt
// failed for a reason the next attempt is not bound by). Only 'held' and 'free' are decisive; the caller falls
// back to the mtime window on every other answer.
//
// Existence is checked before `flock` ever runs, and this is not redundant with the `readdirSync` that already
// found `lockPath` — measured against a real util-linux `flock(1)` 2.39.3: `flock -n <missing-file> -c true`
// exits 0 and CREATES the file, because it opens the path `O_RDONLY|O_CREAT`. A file another process pruned
// between that `readdirSync` and this call would come back "free" from a lock this probe just manufactured, not
// from the one it was asked about, so the check below answers 'gone' instead — from evidence about nothing,
// rather than a fabricated something — and leaves no new file behind.
//
// `'unusable'` covers a `flock` that ran but could not even open a `lockPath` that does still exist: its
// permission bits were changed since the listing that found it (`EACCES`), or the directory containing it is
// itself gone (`ENOENT` on that directory, never on the file — the existence check above already ruled the file
// itself out). Either way `flock(1)` exits 66 (`EX_NOINPUT`), distinct from the plain nonzero exit a held lock
// produces, and it is a standing fact about `lockPath` for the same reason a missing binary is one (no `flock`
// binary, not executable, no such directory for the binary itself — `STANDING_PROBE_ERRNOS`, the same set the
// project-source probe uses): neither clears while this session runs.
//
// The mtime window is the designed fallback for 'unusable' specifically because the same cause does not also
// stop the heartbeat — measured against the same binary, `touch` on a lock file stripped of its permission bits
// still succeeds, because updating a file's own mtime is a POSIX owner privilege that bypasses the file's own
// mode, while `flock`'s `open()` is not. So the heartbeat (`while kill -0 $$; do touch …; sleep 10; done` in
// `bgWrapperPreamble`) keeps writing a live, current timestamp in exactly the case this probe cannot read the
// file. A standing failure must not fall through to the catch-all 'unanswered' below just because it arrived
// with a numeric exit status: 'unanswered' defaults to alive with no expiry other than the next hook's own
// re-ask, so treating a failure that will not clear on its own as 'unanswered' would gate ralph and kb forever
// with no event that could end it — the mtime window is what gives 'unusable' an ending instead.
//
// 'unanswered' — transient, not a standing fact about the machine or about `lockPath` — defaults to alive, and
// that hold really is bounded: un-gating live work and pruning a live task are both finalizations an unanswered
// probe may not authorize, but the next hook invocation probes again, and a machine that recovers answers 'free'
// on its own.
function lockHeld(lockPath) {
  if (!existsSync(lockPath)) return 'gone';
  try {
    execFileSync('flock', ['-n', lockPath, '-c', 'true'], {
      stdio: 'ignore',
      timeout: LOCK_PROBE_TIMEOUT_MS,
    });
    return 'free'; // acquired ⇒ not held
  } catch (err) {
    if (STANDING_PROBE_ERRNOS.has(err?.code)) return 'unusable'; // flock(1) itself unusable here
    if (err?.status === 66) return 'unusable'; // flock ran but could not open lockPath ⇒ same standing shape
    if (typeof err?.status === 'number') return 'held'; // flock ran, opened lockPath, and refused ⇒ busy
    return 'unanswered'; // could not ask *this time*; the next hook re-asks
  }
}

function pruneBgTask(dir, id) {
  for (const suffix of ['.launched', '.started', '.lock', '.pslock']) {
    try {
      unlinkSync(join(dir, `${id}${suffix}`));
    } catch {}
  }
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(`${id}.exited.`)) {
      try {
        unlinkSync(join(dir, name));
      } catch {}
    }
  }
}

// === Cleanup ===

function pruneEmptyDirs(projectDir, sessionId) {
  // rmdir only succeeds on an empty dir, so this is a safe best-effort sweep.
  tryRmdir(subagentsPath(projectDir, sessionId));
  tryRmdir(bgPath(projectDir, sessionId));
  tryRmdir(sessionRoot(projectDir, sessionId));
}

function tryRmdir(dir) {
  try {
    rmdirSync(dir);
  } catch {}
}
