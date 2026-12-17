#!/usr/bin/env node
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitIfChildProcess, exitIfWrongFlavor, hostKind, readStdin, writeHookOutput } from './lib/hook-utils.mjs';
import { bashPath, projectDirFromInput } from './lib/plugin-paths.mjs';
import { rewritePowerShell } from './lib/powershell-rewrite.mjs';
import { beginBgTask, recordCoralWait } from './lib/live-work-registry.mjs';
import { isCoralOnlyCommand, textInvokesCoralCli, textInvokesCoralWait } from './lib/coral-invocation.mjs';
exitIfChildProcess();
exitIfWrongFlavor();

const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BRIDGE_DIR = join(PLUGIN_ROOT, 'bridge');

function singleQuoted(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// The active plugin's bridge goes first so it shadows any other coral-cli on PATH.
const PATH_PREFIX = `export PATH=${singleQuoted(bashPath(BRIDGE_DIR))}:"$PATH"`;

function rewriteBash(command, sessionId, requiresAllow) {
  const autoApprove = isCoralOnlyCommand(command);
  if (requiresAllow && !autoApprove) return null;
  if (!textInvokesCoralCli(command)) return null;
  const ownerPrefix = typeof sessionId === 'string' && sessionId.length > 0
    ? `; CORAL_OWNER=\${CORAL_OWNER-${singleQuoted(sessionId)}}; export CORAL_OWNER`
    : '';
  return { command: `${PATH_PREFIX}${ownerPrefix}\n${command}`, autoApprove, wait: textInvokesCoralWait(command) };
}

// === Main I/O (fail-open) ===

try {
  const input = JSON.parse(await readStdin());

  if (input.hook_event_name !== 'PreToolUse') process.exit(0);
  const requiresAllow = process.argv.includes('--codex-requires-allow');
  // Both unified exec and Copilot's powershell tool report Bash to plugin hooks.
  // Claude can still run a genuine Git Bash tool alongside PowerShell on Windows.
  const copilot = hostKind() === 'copilot';
  const powershell = input.tool_name === 'PowerShell' ||
    (input.tool_name === 'Bash' && (requiresAllow || copilot) && process.platform === 'win32');
  if (!powershell && input.tool_name !== 'Bash') process.exit(0);

  const command = input.tool_input?.command;
  if (typeof command !== 'string') process.exit(0);
  const background = input.tool_input.run_in_background === true ||
    (copilot && powershell && input.tool_input.mode === 'async');
  const backgroundProject = background && process.platform === 'win32' ? projectDirFromInput(input) : null;
  const rewrite = powershell
    ? rewritePowerShell(command, BRIDGE_DIR, input.session_id, requiresAllow, backgroundProject)
    : rewriteBash(command, input.session_id, requiresAllow);
  const autoApprove = rewrite?.autoApprove;
  // Codex rejects updatedInput without allow; mixed commands must retain normal permission checks.
  if (requiresAllow && !autoApprove) process.exit(0);

  const updatedInput = { ...input.tool_input };
  let nextCommand = rewrite?.command ?? command;
  let changed = !!rewrite;

  if (rewrite?.wait) {
    try {
      recordCoralWait(projectDirFromInput(input), input.session_id);
    } catch {}
  }

  // Wrap any command that will actually run in the background so it records its
  // own start/liveness/exit in the live-work registry. Best-effort: beginBgTask
  // returns null (⇒ command left unwrapped) on invalid session or I/O error.
  if (!powershell && background) {
    const bg = beginBgTask(projectDirFromInput(input), input.session_id);
    if (bg) {
      nextCommand = `${bg.wrapper}\n${nextCommand}`;
      changed = true;
    }
  }

  if (!changed) process.exit(0);
  updatedInput.command = nextCommand;

  writeHookOutput({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      ...(autoApprove ? {
        permissionDecision: 'allow',
        permissionDecisionReason: powershell ? 'PowerShell Coral CLI invocation' : 'bash auto-rewrite',
      } : {}),
      updatedInput,
    },
  });
} catch {
  process.exit(0);
}
