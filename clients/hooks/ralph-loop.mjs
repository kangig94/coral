#!/usr/bin/env node
//
// ralph-loop — multi-event hook driving the `/coral:ralph` iteration loop.
//
//   UserPromptSubmit  : on `/coral:ralph ...`, create state file + inject
//                       a SKILL.md hand-off pointing at it.
//   PreToolUse(Skill) : same for Claude-initiated Skill("coral:ralph").
//   Stop              : end the loop (promise matched, abort sentinel,
//                       maxIterations cap) or `decision: 'block'` to drive
//                       the next iteration.

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { claudeConfigDir, exitIfChildProcess, exitIfWrongFlavor, hostKind, readStdin, readUserMessage, sweepStale, writeHookOutput } from './lib/hook-utils.mjs';
import { projectDirFromInput, projectTmpDir } from './lib/plugin-paths.mjs';
import { RALPH_FIELD_RE, RALPH_MESSAGE_RE } from './lib/coral-skills.mjs';
import { hasLiveWork } from './lib/live-work-registry.mjs';
exitIfChildProcess();
exitIfWrongFlavor();

const DEFAULT_STATE = {
  prompt: '',
  iteration: 1,
  maxIterations: 0,
  completionPromise: 'TASK COMPLETE',
};

const ABORT_SENTINEL = 'STOP_LOOP';
const STATE_FILE_PREFIX = 'ralph-state-';
const STATE_SWEEP_TTL_MS = 24 * 60 * 60_000;
const PROMISE_TAG_RE = /<promise>([\s\S]*?)<\/promise>/;
const ABORT_TAG_RE = /<abort>([\s\S]*?)<\/abort>/;

// === Main I/O ===

try {
  const input = JSON.parse(await readStdin());
  const event = input.hook_event_name;
  const sessionId = input.session_id || input.sessionId;
  const projectDir = resolve(projectDirFromInput(input));

  if (event === 'UserPromptSubmit') {
    if (!sessionId) process.exit(0);
    if (!RALPH_MESSAGE_RE.test(readUserMessage(input))) process.exit(0);
    const statePath = createStateFile(projectDir, sessionId);
    writeHookOutput({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: buildAdditionalContext(statePath),
      },
    });
    process.exit(0);
  }

  if (event === 'PreToolUse') {
    if (!sessionId) process.exit(0);
    const skill = input.tool_input?.skill || '';
    if (!RALPH_FIELD_RE.test(skill)) process.exit(0);
    const statePath = createStateFile(projectDir, sessionId);
    writeHookOutput({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: buildAdditionalContext(statePath),
      },
    });
    process.exit(0);
  }

  if (event !== 'Stop') process.exit(0);
  if (input.stop_reason === 'context_limit' || input.stopReason === 'context_limit' || input.user_requested === true) {
    process.exit(0);
  }
  if (!sessionId) process.exit(0);

  const statePath = getStatePath(projectDir, sessionId);
  const markerPath = getActiveMarkerPath(projectDir, sessionId);
  if (!existsSync(statePath)) {
    // A missing state file is also the ordinary shape of "this session never ran ralph", so the two
    // cannot be told apart from the state file alone. The marker outlives it to name which one this
    // is, and is consumed here so a lost loop is reported once instead of on every later Stop.
    if (existsSync(markerPath)) {
      deleteFile(markerPath);
      writeHookOutput({
        systemMessage: `Ralph loop state is gone (${statePath}), so the loop stopped without finishing. Re-run /coral:ralph to start it again.`,
      });
    }
    process.exit(0);
  }

  const state = readState(statePath);
  if (!state || !state.prompt) process.exit(0);

  const stateDir = dirname(statePath);

  if (state.maxIterations > 0 && state.iteration >= state.maxIterations) {
    endLoop(statePath, markerPath, stateDir);
  }

  const transcriptPath = input.transcript_path ?? input.transcriptPath;
  const assistantText = extractAssistantText(input.last_assistant_message)
    || readLastAssistantText(transcriptPath, hostKind());

  const abortText = extractAbortText(assistantText);
  if (abortText && normalizeWhitespace(abortText) === ABORT_SENTINEL) {
    endLoop(statePath, markerPath, stateDir);
  }

  if (state.completionPromise) {
    const promiseText = extractPromiseText(assistantText);
    if (promiseText && normalizeWhitespace(promiseText) === normalizeWhitespace(state.completionPromise)) {
      endLoop(statePath, markerPath, stateDir);
    }
  }

  // Defer the next iteration while any background work (subagent or backgrounded
  // Bash/Monitor) is still running; the loop resumes when its completion wakes the
  // session and this Stop reruns.
  const liveWork = hasLiveWork(projectDir, sessionId, transcriptPath);
  if (liveWork.live) {
    if (liveWork.notice) writeHookOutput({ systemMessage: `Ralph is deferring: ${liveWork.notice}` });
    process.exit(0);
  }

  const nextState = { ...state, iteration: state.iteration + 1 };
  atomicWriteJson(statePath, nextState);

  writeHookOutput({
    decision: 'block',
    reason: buildBlockReason(state, sessionId),
    systemMessage: `🔄 Ralph iteration ${nextState.iteration}`,
  });
} catch {
  process.exit(0);
}

// === State file management ===

function getStatePath(projectDir, sessionId) {
  return join(projectTmpDir(projectDir), `${STATE_FILE_PREFIX}${sessionId}.json`);
}

// Shares STATE_FILE_PREFIX so the existing stale sweep reclaims it on the same TTL as the state file.
function getActiveMarkerPath(projectDir, sessionId) {
  return join(projectTmpDir(projectDir), `${STATE_FILE_PREFIX}${sessionId}.active`);
}

function createStateFile(projectDir, sessionId) {
  const statePath = getStatePath(projectDir, sessionId);
  atomicWriteJson(statePath, DEFAULT_STATE);
  atomicWriteJson(getActiveMarkerPath(projectDir, sessionId), { startedAt: Date.now() });
  return statePath;
}

function readState(statePath) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  return {
    prompt: typeof state?.prompt === 'string' ? state.prompt : '',
    iteration: Number.isInteger(state?.iteration) ? state.iteration : DEFAULT_STATE.iteration,
    maxIterations: Number.isInteger(state?.maxIterations) ? state.maxIterations : DEFAULT_STATE.maxIterations,
    completionPromise: typeof state?.completionPromise === 'string'
      ? state.completionPromise
      : DEFAULT_STATE.completionPromise,
  };
}

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  writeFileSync(tempPath, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
  renameSync(tempPath, path);
}

function deleteFile(path) {
  try {
    unlinkSync(path);
  } catch {}
}

function endLoop(statePath, markerPath, stateDir) {
  deleteFile(statePath);
  deleteFile(markerPath);
  sweepStale(stateDir, STATE_FILE_PREFIX, STATE_SWEEP_TTL_MS);
  process.exit(0);
}

// === Prompt injection ===

// Stop exits when this path is absent, so text that authorizes removing it ends the loop before
// its first iteration. This string may name the path and defer; it may not restate what to put in
// the file, because a copy of another document's steps drifts without failing anything here.
function buildAdditionalContext(statePath) {
  return `Ralph loop state file: ${statePath}. Read it, then fill it in per SKILL.md step 1 — write the prompt field, and optionally maxIterations and completionPromise. This file drives loop continuation in every mode: leave it in place, and do not delete it.`;
}

function buildBlockReason(state, sessionId) {
  const ctxNote = buildCtxNote(sessionId);
  return `${state.prompt}\n\n`
    + `If already complete, output <promise>${state.completionPromise}</promise> immediately.\n\n`
    + `If the loop must end without completion (unrecoverable error, blocking question for the user, requirements fundamentally unclear), write the reason in your reply body and output <abort>${ABORT_SENTINEL}</abort> on a separate line to terminate.\n\n`
    + `Otherwise, continue from where you left off.${ctxNote}`;
}

function buildCtxNote(sessionId) {
  const ctxPct = readCtxPct(sessionId);
  if (ctxPct == null) {
    return '\n\nDo NOT stop due to context concerns — auto-compact handles context management automatically.';
  }
  const compactPct = parseInt(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, 10) || 95;
  if (ctxPct >= compactPct - 10) {
    return `\n\nContext usage is at ${ctxPct}%. Continue working — auto-compact will trigger automatically.`;
  }
  return `\n\nContext usage is currently ${ctxPct}%. Do NOT stop due to context concerns.`;
}

function readCtxPct(sessionId) {
  try {
    const sessionsPath = join(claudeConfigDir(), 'hud', '.coral-sessions.json');
    const all = JSON.parse(readFileSync(sessionsPath, 'utf8'));
    const entry = all[sessionId];
    if (!entry || entry.ctx == null) return null;
    if (Date.now() - (entry.ts || 0) > 5 * 60 * 1000) return null;
    return entry.ctx;
  } catch {
    return null;
  }
}

// === Assistant-text extraction (transcript + tag parsing) ===

function extractAssistantText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractAssistantText).filter(Boolean).join('\n');
  if (typeof value !== 'object') return '';

  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string') return value.content;
  if (Array.isArray(value.content)) {
    return value.content
      .map(block => {
        if (typeof block === 'string') return block;
        if (block?.type === 'text' && typeof block.text === 'string') return block.text;
        return extractAssistantText(block);
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value.message) return extractAssistantText(value.message);

  return '';
}

function readLastAssistantText(transcriptPath, host) {
  const lines = readTranscriptTail(transcriptPath);
  if (!lines) return '';

  let completedTurnId;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (host === 'copilot') {
        if (entry?.agentId != null) continue;
        if (entry?.type === 'assistant.turn_start' || entry?.type === 'user.message') break;
        if (entry?.type === 'assistant.turn_end') {
          if (completedTurnId !== undefined || typeof entry.data?.turnId !== 'string' || entry.data.turnId === '') break;
          completedTurnId = entry.data.turnId;
        }
        if (entry?.type === 'assistant.message' && completedTurnId !== undefined
          && entry.data?.turnId === completedTurnId && entry.data.phase === 'final_answer') {
          return extractAssistantText(entry.data.content);
        }
        continue;
      }

      const message = entry?.message;
      if (message?.role !== 'assistant' && entry?.type !== 'assistant') continue;
      const text = extractAssistantText(message || entry);
      if (text) return text;
    } catch {}
  }

  return '';
}

function readTranscriptTail(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;

  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const { size } = fstatSync(fd);
    const readSize = Math.min(size, 512 * 1024);
    const buffer = Buffer.alloc(readSize);
    readSync(fd, buffer, 0, readSize, size - readSize);
    const lines = buffer.toString('utf8').split('\n');
    if (size > readSize) lines.shift();
    return lines;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function extractPromiseText(text) {
  return text ? (text.match(PROMISE_TAG_RE)?.[1]?.trim() || '') : '';
}

function extractAbortText(text) {
  return text ? (text.match(ABORT_TAG_RE)?.[1]?.trim() || '') : '';
}

function normalizeWhitespace(text) {
  return text.trim().replace(/\s+/g, ' ');
}
