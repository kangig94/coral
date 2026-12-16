// Claude Code loads this file where there is no Node and no DOM: an import must need neither, and everything outside the
// plugin is reached through `$`.
import { coralJobsCommands } from './lib/coral-invocation.mjs';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUIDS = new RegExp(UUID, 'g');
const IS_UUID = new RegExp(`^${UUID}$`);
const LAUNCH_HEADER = new RegExp(
  `^(?:Provider job |Workflow \\S+ \\S+ \\(job )(${UUID})(?: execution #(\\d+))?(?: (?:running|queued)|\\))$`,
);
const LAUNCH_LEAD = 'Wait for completion with the command below.';
const WAIT_LINE = new RegExp(`^command=coral-cli jobs wait (${UUID})$`);
const TERMINAL_LINE = new RegExp(
  `^Job (${UUID})(?: \\(slot .*?\\))?(?: execution #(\\d+))?` +
    '(?: completed| aborted: | provider exited | failed: | errored: |: terminal$)',
);
const DISMISSAL_LINES = new Map([
  ['release', new RegExp(`^Job ${UUID} released; it continues running\\.$`)],
  ['abort', /^(?:Aborted jobs|Stop requested for jobs): /],
]);
// Job output can quote any command, so only this closed grammar may be run again. It must reach the end of the printed
// command: a cut one would lose an argument, such as an earlier failure that decides the exit code.
const CONTINUATION = new RegExp(
  `coral-cli jobs wait ${UUID}(?: ${UUID})* --all(?: --all-outcome (?:refused|\\d+:\\d+))?(?: --cursor \\d+)?` +
    '(?=`| to continue waiting|$)',
  'gm',
);

const INTERRUPTED_EXIT = 75;
const MAX_RESUMES = 5;
const MAX_WAIT_JOB_IDS = 128;
const PROJECT_LOOKUP_TIMEOUT_MS = 5_000;
// Measured on Claude Code 2.1.286, 2.1.325 and 2.1.345: a background command that asks for no limit gets 30 minutes, and
// two hours is the most it can ask for unless the person raises it.
const BACKGROUND_LIMIT_MS = 7_200_000;
// `$.fs.read` rejects an answer over 4 MiB, and a long job's progress can exceed it.
const OUTPUT_TAIL_BYTES = 1024 * 1024;

const GUIDANCE = `# Coral job waits

Coral jobs you launch from the main conversation are waited on for you. Unless your next step waits for them itself, they join one background \`coral-cli jobs wait\` per project, and its task-notification arrives when they finish, even while you are still working. Keep working or end the turn, then read the notification's output file for the results.

- When you need a result before you can continue, run \`coral-cli jobs wait\` yourself in the foreground. Results you collect this way do not normally notify you again.
- Do not start another background wait for the same jobs. This replaces running the printed wait command in the background yourself.
- If a note says an automatic wait could not start or stopped resuming, wait for those jobs yourself.
- Only the main conversation is covered. A subagent waits for the jobs it launches.`;

/**
 * @typedef {{ jobId: string, execution: number | undefined }} Execution
 * @typedef {Execution & { since: number, isHandedOver: boolean }} TrackedJob
 * @typedef {{ command: string, jobs: TrackedJob[] }} WaitCommand
 * @typedef {{ command: unknown, jobs: TrackedJob[] }} ModelTask
 * @typedef {WaitCommand & { description: string, resumes: number, hasOutlivedStop: boolean }} ModWait
 * @typedef {{ started: TrackedJob[], refused: TrackedJob[], notes: string[] }} ArmOutcome
 */

let step = 0;
/** @type {string | undefined} */
let sessionRefusal;
/** @type {Map<string, TrackedJob>} */
const unwaited = new Map();
/** @type {Map<string, ModWait>} */
const modWaits = new Map();
/** @type {Map<string, ModelTask>} */
const modelTasks = new Map();
/** @type {Set<string>} */
const settled = new Set();
/** @type {Promise<boolean> | undefined} */
let active;

/** @param {import('claude-code').EngineInterface} $ */
async function isActive($) {
  if ((await $.env.get('CORAL_CHILD')) === '1') return false;
  const requested = (await $.env.get('CORAL_FLAVOR')) ?? 'prod';
  const manifest = await $.fs.read(`${$.plugin.root}/bridge/manifest.json`).catch(() => '');
  return requested === (/"flavor"\s*:\s*"dev"/.test(manifest) ? 'dev' : 'prod');
}

/** @param {RegExpExecArray} line @returns {Execution} */
function executionIn([, jobId = '', ordinal]) {
  return { jobId, execution: ordinal === undefined ? undefined : Number(ordinal) };
}

/** @param {string} output @param {unknown} [command] whose output it is */
function readJobLines(output, command) {
  const dismissals = jobsCommands(command).flatMap(({ action }) => DISMISSAL_LINES.get(action) ?? []);
  /** @type {(Execution & { kind: 'launched' | 'ended' | 'dismissed' })[]} */
  const events = [];
  let previous = '';
  for (const line of output.split('\n')) {
    const launched = LAUNCH_HEADER.exec(line);
    const ended = TERMINAL_LINE.exec(line);
    const waitable = previous === LAUNCH_LEAD ? WAIT_LINE.exec(line)?.[1] : undefined;
    if (launched !== null) events.push({ kind: 'launched', ...executionIn(launched) });
    if (ended !== null) events.push({ kind: 'ended', ...executionIn(ended) });
    const last = events.at(-1);
    if (waitable !== undefined && !(last?.kind === 'launched' && last.jobId === waitable)) {
      events.push({ kind: 'launched', jobId: waitable, execution: undefined });
    }
    if (dismissals.some((dismissal) => dismissal.test(line))) {
      for (const jobId of line.match(UUIDS) ?? []) events.push({ kind: 'dismissed', jobId, execution: undefined });
    }
    previous = line;
  }
  return events;
}

/** @param {string} output */
function readResults(output) {
  return readJobLines(output).filter(({ kind }) => kind === 'ended');
}

/** @param {unknown} command @returns {{ action: string, args: string[] }[]} */
function jobsCommands(command) {
  return typeof command === 'string' ? coralJobsCommands(command) : [];
}

/** @param {unknown} command @param {readonly string[]} actions */
function jobIdsNamedTo(command, actions) {
  return jobsCommands(command)
    .filter(({ action }) => actions.includes(action))
    .flatMap(({ args }) => args.filter((argument) => IS_UUID.test(argument)));
}

/** @param {string} text */
function readNotification(text) {
  // Command output can follow the summary, so the status is read before it.
  const header = text.slice(0, text.indexOf('<summary>'));
  const event = /<event>([\s\S]*?)<\/event>/.exec(text)?.[1] ?? '';
  return {
    taskId: /<task-id>(.*?)<\/task-id>/.exec(text)?.[1] ?? '',
    outputFile: /<output-file>(.*?)<\/output-file>/.exec(text)?.[1],
    event,
    // Measured on Claude Code 2.1.325 and 2.1.345: a notice about a command still running carries no status, and neither
    // does the end of a Monitor whose time ran out.
    hasEnded:
      /<status>(?:completed|failed|killed)<\/status>/.test(header) || /^\[Monitor (?:expired|timed out)/.test(event),
    exitCode: Number(/exit code (\d+)\)?<\/summary>/.exec(text)?.[1]),
    hasReachedTimeLimit: / stopped after reaching its background time limit<\/summary>/.test(text),
  };
}

/** @param {Execution} job */
function keyOf({ jobId, execution }) {
  return execution === undefined ? undefined : `${jobId}#${execution}`;
}

/** @param {Execution} job */
function isSettled(job) {
  const key = keyOf(job);
  return key !== undefined && settled.has(key);
}

/** @param {Execution} job */
function settle(job) {
  const key = keyOf(job);
  if (key === undefined) return;
  settled.add(key);
  if (unwaited.get(job.jobId)?.execution === job.execution) unwaited.delete(job.jobId);
}

function trackedJobs() {
  return [...unwaited.values(), ...[...modWaits.values(), ...modelTasks.values()].flatMap(({ jobs }) => jobs)];
}

/** @param {Execution} job */
function isAccountedFor({ jobId, execution }) {
  if (execution === undefined) return false;
  return (
    isSettled({ jobId, execution }) ||
    trackedJobs().some((job) => job.jobId === jobId && job.execution !== undefined && job.execution >= execution)
  );
}

/** @param {string} jobId @returns {string[]} the mod's tasks that were waiting for it */
function dismiss(jobId) {
  /** @param {TrackedJob} job */
  const isOther = (job) => job.jobId !== jobId;
  for (const job of trackedJobs()) if (!isOther(job)) settle(job);
  unwaited.delete(jobId);
  for (const task of modelTasks.values()) task.jobs = task.jobs.filter(isOther);
  const waiting = [...modWaits].filter(([, { jobs }]) => !jobs.every(isOther));
  for (const [, wait] of waiting) {
    wait.jobs = wait.jobs.filter(isOther);
    // Safe only because a dismissal runs inside a turn, whose own Stop judges this wait again.
    wait.hasOutlivedStop = false;
  }
  return waiting.map(([taskId]) => taskId);
}

/**
 * @param {string} output
 * @param {unknown} command whose output it is
 * @param {string} shown what the model read of it
 */
function recordOutput(output, command, shown) {
  const waitedFor = jobIdsNamedTo(command, ['wait']);
  for (const result of readResults(shown)) settle(result);
  for (const result of readResults(output)) if (waitedFor.includes(result.jobId)) settle(result);

  const launched = new Set();
  /** @type {Set<string>} */
  const narrowedWaits = new Set();
  for (const { kind, jobId, execution } of readJobLines(output, command)) {
    if (kind === 'launched' && !isAccountedFor({ jobId, execution })) {
      unwaited.set(jobId, { jobId, execution, since: step, isHandedOver: false });
      launched.add(jobId);
    }
    if (kind === 'dismissed') for (const taskId of dismiss(jobId)) narrowedWaits.add(taskId);
  }
  return { launched: [...launched].filter((jobId) => unwaited.has(jobId)), narrowedWaits };
}

/** @param {readonly TrackedJob[]} jobs */
function claim(jobs) {
  return jobs.filter((job) => unwaited.get(job.jobId) === job && unwaited.delete(job.jobId));
}

/** @param {readonly TrackedJob[]} jobs @param {{ isHandedOver: boolean }} state whether the model was told to wait itself */
function leaveUnwaited(jobs, { isHandedOver }) {
  for (const job of jobs) {
    // An entry stored since these were claimed is a later launch, which an earlier one must not displace.
    if (isAccountedFor(job) || unwaited.has(job.jobId)) continue;
    unwaited.set(job.jobId, Object.assign(job, { since: step, isHandedOver }));
  }
}

function armableJobs() {
  return [...unwaited.values()].filter(({ isHandedOver }) => !isHandedOver);
}

/** @param {string | undefined} taskId @param {unknown} command */
function trackModelTask(taskId, command) {
  if (taskId === undefined) return;
  const waitedFor = jobIdsNamedTo(command, ['wait']);
  modelTasks.set(taskId, {
    command,
    jobs: claim([...unwaited.values()].filter(({ jobId }) => waitedFor.includes(jobId))),
  });
}

/** @param {string} output @param {readonly TrackedJob[]} jobs */
function printedContinuation(output, jobs) {
  const command = output.match(CONTINUATION)?.at(-1);
  if (command === undefined) return undefined;
  const named = new Set(command.match(UUIDS));
  const remaining = jobs.filter(({ jobId }) => named.has(jobId));
  return remaining.length === named.size ? { command, jobs: remaining } : undefined;
}

/**
 * @param {ReturnType<typeof readNotification>} notification
 * @param {string} output
 * @param {readonly TrackedJob[]} jobs
 * @returns {WaitCommand | undefined}
 */
function remainingWait({ exitCode, hasReachedTimeLimit }, output, jobs) {
  if (exitCode !== INTERRUPTED_EXIT && !hasReachedTimeLimit) return undefined;
  const continuation = printedContinuation(output, jobs);
  if (continuation !== undefined || !hasReachedTimeLimit) return continuation;
  const results = readResults(output);
  const remaining = jobs.filter(({ jobId }) => !results.some((result) => result.jobId === jobId));
  return remaining.length === 0 ? undefined : { command: waitCommand(remaining), jobs: remaining };
}

/** @param {string} output @param {readonly TrackedJob[]} jobs the jobs the output must account for */
function hasNothingNew(output, jobs) {
  const results = readResults(output);
  return results.every(isSettled) && jobs.every(({ jobId }) => results.some((result) => result.jobId === jobId));
}

/** @param {import('claude-code').EngineInterface} $ @param {string | undefined} path */
async function readTail($, path) {
  if (path === undefined) return undefined;
  try {
    const { size } = await $.fs.stat(path);
    return await (size <= OUTPUT_TAIL_BYTES ? $.fs.read(path) : $.fs.read(path, { offset: size - OUTPUT_TAIL_BYTES }));
  } catch {
    return undefined;
  }
}

/**
 * @param {import('claude-code').EngineInterface} $
 * @param {import('claude-code').ToolCallResult<'Bash'>} ran
 */
async function bashOutput($, ran) {
  if (ran.deny !== undefined) return '';
  if (ran.isError) return ran.text ?? '';
  return (await readTail($, ran.result.persistedOutputPath)) ?? ran.result.stdout;
}

/** @param {readonly Execution[]} jobs */
function waitCommand(jobs) {
  return `coral-cli jobs wait ${jobs.map(({ jobId }) => jobId).join(' ')} --all`;
}

/** @param {import('claude-code').EngineInterface} $ @param {readonly TrackedJob[]} jobs */
async function groupByProject($, jobs) {
  const cwd = await $.session.cwd();
  const projects = await $.process
    .run([`${$.plugin.root}/bridge/coral-cli`, 'jobs', 'list', '--json'], { timeoutMs: PROJECT_LOOKUP_TIMEOUT_MS })
    .then(({ stdout }) => {
      /** @type {{ jobId: string, status: { projectRoot: string } }[]} */
      const rows = JSON.parse(stdout);
      return new Map(rows.map(({ jobId, status }) => [jobId, status.projectRoot]));
    })
    .catch(() => new Map());
  /** @type {Map<string, TrackedJob[]>} */
  const groups = new Map();
  for (const job of jobs) {
    const project = projects.get(job.jobId) ?? cwd;
    groups.set(project, [...(groups.get(project) ?? []), job]);
  }
  return groups;
}

/** @param {string} project @param {TrackedJob[]} jobs @returns {ModWait} */
function newWait(project, jobs) {
  const name = project.split('/').at(-1) || project;
  return {
    command: waitCommand(jobs),
    description: `Wait for ${jobs.length} Coral job${jobs.length === 1 ? '' : 's'} in ${name}`,
    jobs,
    resumes: 0,
    hasOutlivedStop: false,
  };
}

/**
 * @param {import('claude-code').EngineInterface} $
 * @param {ModWait} wait
 * @returns {Promise<string | undefined>} why it did not start
 */
async function start($, wait) {
  const input = {
    command: wait.command,
    description: wait.description,
    run_in_background: true,
    dangerouslyDisableSandbox: true,
    timeout: BACKGROUND_LIMIT_MS,
  };
  if (sessionRefusal !== undefined) return sessionRefusal;
  try {
    // A mod's own call opens no dialog and, on Claude Code 2.1.345, runs past an ask or deny rule.
    const verdict = await $.tool.check({ tool: 'Bash', input });
    if (verdict.decision !== 'allow') return verdict.reason ?? 'no permission rule allows it';
    const ran = await $.tool.call({ tool: 'Bash', ...input });
    if (ran.deny !== undefined || ran.isError) return ran.deny ?? ran.text ?? 'it failed';
    const taskId = ran.result.backgroundTaskId;
    if (taskId === undefined) return 'it did not run in the background';
    if (ran.result.backgroundEndsWithFinalResponse) {
      sessionRefusal = 'this session stops background commands at its final response';
      await $.tool.call({ tool: 'TaskStop', task_id: taskId });
      return sessionRefusal;
    }
    modWaits.set(taskId, wait);
    return undefined;
  } catch (error) {
    return String(error);
  }
}

/**
 * @param {import('claude-code').EngineInterface} $
 * @param {readonly TrackedJob[]} jobs
 * @returns {Promise<ArmOutcome>}
 */
async function waitInBackground($, jobs) {
  /** @type {ArmOutcome} */
  const outcome = { started: [], refused: [], notes: [] };
  if (jobs.length === 0) return outcome;
  for (const [project, group] of await groupByProject($, jobs)) {
    const claimed = claim(group);
    for (let from = 0; from < claimed.length; from += MAX_WAIT_JOB_IDS) {
      const wait = newWait(project, claimed.slice(from, from + MAX_WAIT_JOB_IDS));
      const refusal = await start($, wait);
      if (refusal === undefined) {
        outcome.started.push(...wait.jobs);
      } else {
        leaveUnwaited(wait.jobs, { isHandedOver: false });
        outcome.refused.push(...wait.jobs);
        outcome.notes.push(`Coral could not start the automatic wait (${refusal}). Run \`${wait.command}\` yourself.`);
      }
    }
  }
  return outcome;
}

/** @param {import('claude-code').EngineInterface} $ @param {string} taskId */
async function stopTask($, taskId) {
  const stopped = await $.tool
    .call({ tool: 'TaskStop', task_id: taskId })
    .catch((error) => ({ deny: String(error), isError: undefined }));
  return stopped.deny === undefined && !stopped.isError;
}

/**
 * A wait that cannot be stopped may still be running, so it keeps its remaining jobs and its own end reports them.
 *
 * @param {import('claude-code').EngineInterface} $
 * @param {Iterable<string>} taskIds
 */
async function replaceWaits($, taskIds) {
  for (const taskId of taskIds) {
    const wait = modWaits.get(taskId);
    if (wait === undefined || !(await stopTask($, taskId))) continue;
    modWaits.delete(taskId);
    leaveUnwaited(wait.jobs, { isHandedOver: false });
    await waitInBackground($, wait.jobs);
  }
}

/** @param {ArmOutcome} outcome */
function handOver({ refused }) {
  for (const job of refused) job.isHandedOver = true;
}

/** @param {import('claude-code').EngineInterface} $ @param {ArmOutcome} outcome */
async function tellModel($, outcome) {
  if (outcome.notes.length === 0) return;
  const content = [{ type: /** @type {const} */ ('text'), text: outcome.notes.join('\n\n') }];
  const appended = await $.session
    .append({ message: { type: 'user', content } })
    .catch((error) => ({ deny: String(error) }));
  if (appended.deny === undefined) handOver(outcome);
}

/**
 * @template {{ context?: readonly string[] }} T
 * @param {T} carrier
 * @param {string} note
 */
function withNote(carrier, note) {
  return { ...carrier, context: [...(carrier.context ?? []), note] };
}

/**
 * @param {import('claude-code').EngineInterface} $
 * @param {ModelTask} task
 * @param {string} output
 * @param {import('claude-code').PromptSubmitInput} e
 * @param {(e: import('claude-code').PromptSubmitInput) => Promise<import('claude-code').PromptSubmitResult>} next
 */
async function deliver($, task, output, e, next) {
  const submitted = await next(e);
  if (submitted.drop !== undefined) return submitted;
  const { narrowedWaits } = recordOutput(output, task.command, readNotification(e.text).event);
  await replaceWaits($, narrowedWaits);
  return submitted;
}

/**
 * @param {import('claude-code').EngineInterface} $
 * @param {ModWait} wait
 * @param {WaitCommand} remaining
 * @param {string} output
 * @param {import('claude-code').PromptSubmitInput} e
 * @param {(e: import('claude-code').PromptSubmitInput) => Promise<import('claude-code').PromptSubmitResult>} next
 */
async function resumeInterruptedWait($, wait, remaining, output, e, next) {
  const refusal =
    wait.resumes === MAX_RESUMES
      ? `it was interrupted ${MAX_RESUMES + 1} times`
      : await start($, { ...wait, ...remaining, resumes: wait.resumes + 1 });
  if (refusal !== undefined) {
    leaveUnwaited(wait.jobs, { isHandedOver: true });
    const note = `The automatic Coral wait was interrupted and stopped resuming (${refusal}). Run \`${remaining.command}\` yourself to keep waiting.`;
    return deliver($, wait, output, withNote(e, note), next);
  }

  const finished = wait.jobs.filter((job) => !remaining.jobs.includes(job));
  if (hasNothingNew(output, finished)) return { drop: 'a Coral wait was interrupted and resumed in the background.' };
  leaveUnwaited(finished, { isHandedOver: true });
  const resumed = remaining.jobs.map(({ jobId }) => jobId).join(', ');
  const note = `This Coral wait was interrupted. Read its output for the jobs that finished. ${resumed} are waited on again in the background automatically; do not run the printed continuation.`;
  return deliver($, wait, output, withNote(e, note), next);
}

/** @param {{ agentId?: string }} e @param {{ origin: { plugin: string } }} next */
function isMainConversationCall(e, next) {
  return e.agentId === undefined && next.origin.plugin === 'engine';
}

/** @param {import('claude-code').On} on */
export function register(on) {
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e);
    if (!(await (active ??= isActive($)))) return composed;
    const section = { id: `${$.plugin.name}:job-waits`, text: GUIDANCE, scope: /** @type {const} */ ('session') };
    return { sections: [...composed.sections, section] };
  });

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e);
    if (!isMainConversationCall(e, next) || ran.deny !== undefined) return ran;
    if (!(await (active ??= isActive($)))) return ran;

    const { launched, narrowedWaits } = recordOutput(await bashOutput($, ran), e.command, ran.text ?? '');
    trackModelTask(ran.isError ? undefined : ran.result.backgroundTaskId, e.command);
    await replaceWaits($, narrowedWaits);
    if (launched.length === 0) return ran;
    return withNote(
      ran,
      `Unless your next step waits for them, Coral jobs ${launched.join(', ')} are waited on in the background automatically and a task-notification reports their end. Do not start another background wait for them.`,
    );
  });

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    const ran = await next(e);
    if (!isMainConversationCall(e, next) || ran.deny !== undefined || ran.isError) return ran;
    if (await (active ??= isActive($))) trackModelTask(ran.result.taskId, e.command);
    return ran;
  });

  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e);
    if (!isMainConversationCall(e, next) || ran.deny !== undefined || ran.isError) return ran;
    const task = modelTasks.get(ran.result.task_id);
    if (task === undefined) return ran;
    // Measured on Claude Code 2.1.286, 2.1.325 and 2.1.345: a stopped task sends no notification.
    modelTasks.delete(ran.result.task_id);
    leaveUnwaited(task.jobs, { isHandedOver: false });
    return ran;
  });

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e);
    const thisStep = ++step;
    const response = yield* next(e);
    // A step that calls no tool ends the turn, where `classic.Stop` can still send the model back.
    if (response.toolUses.length === 0) return response;

    const decidedByModel = new Set(
      response.toolUses.flatMap(({ input }) =>
        jobIdsNamedTo(/** @type {{ command?: unknown }} */ (input)?.command, ['wait', 'release', 'abort']),
      ),
    );
    // A tool can finish while its own step still streams, so a job launched by this step is left for the next one.
    const due = armableJobs().filter(({ jobId, since }) => since < thisStep && !decidedByModel.has(jobId));
    await tellModel($, await waitInBackground($, due));
    return response;
  });

  on('classic.Stop', async ($, e, next) => {
    const outcome = await waitInBackground($, armableJobs());
    const started = outcome.started.map(({ jobId, execution }) => ({ jobId, execution }));
    const outliving = [...modWaits.values()].filter(({ hasOutlivedStop }) => !hasOutlivedStop);
    for (const wait of outliving) wait.hasOutlivedStop = true;
    const stopped = await next({ ...e, ...(started.length === 0 ? {} : { coral_waited_executions: started }) });
    handOver(outcome);
    const blocks = [stopped.block, ...outcome.notes].filter((block) => block !== undefined);
    if (blocks.length === 0) return stopped;
    for (const wait of outliving) wait.hasOutlivedStop = false;
    return { ...stopped, block: blocks.join('\n\n') };
  });

  on('turn.complete', async ($, e, next) => {
    // Measured on Claude Code 2.1.325 and 2.1.345: after an interruption, background work is refused until the person
    // sends input.
    if (e.agentId === undefined && e.reason !== 'aborted') {
      await tellModel($, await waitInBackground($, armableJobs()));
    }
    return next(e);
  });

  on('session.end', async (_$, e, next) => {
    for (const tracked of [unwaited, modWaits, modelTasks, settled]) tracked.clear();
    return next(e);
  });

  on('prompt.submit', { origin: { kind: 'task-notification' } }, async ($, e, next) => {
    const notification = readNotification(e.text);
    const { taskId } = notification;
    const wait = modWaits.get(taskId);
    const task = wait ?? modelTasks.get(taskId);
    if (task === undefined) return next(e);
    if (!notification.hasEnded) return deliver($, task, notification.event, e, next);

    modelTasks.delete(taskId);
    modWaits.delete(taskId);
    const { jobs } = task;
    const output = (await readTail($, notification.outputFile)) ?? notification.event;
    if (wait === undefined) {
      leaveUnwaited(jobs, { isHandedOver: false });
      return deliver($, task, output, e, next);
    }

    const remaining = remainingWait(notification, output, jobs);
    if (remaining !== undefined) return resumeInterruptedWait($, wait, remaining, output, e, next);
    if (!wait.hasOutlivedStop && (jobs.length === 0 || hasNothingNew(output, jobs))) {
      return { drop: 'a Coral wait ended with nothing new to report.' };
    }
    leaveUnwaited(jobs, { isHandedOver: true });
    return deliver($, wait, output, e, next);
  });
}
