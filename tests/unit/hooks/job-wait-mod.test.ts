import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSessionCommands } from '#src/cli/commands/session.js';
import type * as DispatchMod from '#src/cli/dispatch.js';
import { WaitResumeError } from '#src/cli/errors.js';
import { formatAbortResult, formatJobDetail, formatJobSendResult, formatLaunch } from '#src/cli/format/jobs.js';
import { formatWaitSnapshot, formatWaitTerminal, formatWaitWaiting } from '#src/cli/format/wait.js';
import type { JobsReleaseResult, JobTerminal } from '#src/jobs/records.js';
import { MAX_WAIT_JOB_IDS } from '#src/jobs/wait/stream-event.js';
import { createBuiltInProviderRegistry } from '#src/providers/bootstrap.js';
import { EXECUTION_JOB_ID } from '#tests/helpers/job-executions.js';
import { jobReadSurfaceFixture } from '#tests/helpers/job-read-surface.js';

const releaseJobs = vi.hoisted(() => vi.fn());
vi.mock('#src/cli/dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DispatchMod>()),
  makeClient: () => ({ releaseJobs }),
}));

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

type Fields = Record<string, any>;
type Next = ((e: Fields) => any) & { origin: { plugin: string } };
type Hook = ($: Fields, e: Fields, next: Next) => any;
type Bash = { stdout?: string; exitCode?: number; taskId?: string; isTooLarge?: boolean };
type Caller = { agentId?: string; plugin?: string };

/** Event and result shapes as measured on Claude Code 2.1.325 and 2.1.345, persisted results and stops also on 2.1.286. */
class Host {
  readonly hooks: { event: string; matcher: Fields; hook: Hook }[] = [];
  readonly env: Record<string, string> = {};
  readonly files = new Map([['/plugin/bridge/manifest.json', '{"flavor":"prod"}']]);
  readonly projects: Record<string, string> = {};
  readonly notes: string[] = [];
  readonly calls: Fields[] = [];
  readonly checks: Fields[] = [];
  readonly processes: string[][] = [];
  readLimit = 4 * 1024 * 1024;
  readsFromOffset = true;
  listing = async () =>
    JSON.stringify(Object.entries(this.projects).map(([jobId, projectRoot]) => ({ jobId, status: { projectRoot } })));
  appended: Fields = {};
  verdict: Fields = { decision: 'allow' };
  answer = ({ tool, task_id }: Fields): Fields =>
    tool === 'TaskStop'
      ? { result: { task_id } }
      : { result: { stdout: '', backgroundTaskId: `task-${this.calls.length}` } };

  readonly $ = {
    plugin: { root: '/plugin', name: 'coral' },
    env: { get: async (name: string) => this.env[name] },
    fs: {
      stat: async (path: string) => ({ size: this.read(path).length }),
      read: async (path: string, { offset = 0 } = {}) => {
        const text = this.read(path).slice(this.readsFromOffset ? offset : 0);
        if (text.length > this.readLimit) throw new Error('too large');
        return text;
      },
    },
    process: {
      run: async (argv: string[]) => {
        this.processes.push(argv);
        return { stdout: await this.listing() };
      },
    },
    session: {
      cwd: async () => '/work/alpha',
      append: async ({ message }: Fields) => {
        if (this.appended.deny === undefined) this.notes.push(message.content[0].text);
        return this.appended;
      },
    },
    tool: {
      check: async (asked: Fields) => {
        this.checks.push(asked);
        return this.verdict;
      },
      call: async (input: Fields) => {
        this.calls.push(input);
        return this.answer(input);
      },
    },
  };

  private read(path: string): string {
    const text = this.files.get(path);
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    return text;
  }

  raise(event: string, e: Fields, beneath: (e: Fields) => any, plugin = 'engine') {
    const { hook } = this.hooks.find((on) => on.event === event && (on.matcher.tool ?? e.tool) === e.tool)!;
    return hook(this.$, e, Object.assign(beneath, { origin: { plugin } }));
  }

  get commands(): string[] {
    return this.calls.filter(({ tool }) => tool === 'Bash').map(({ command }) => command);
  }

  get stopped(): string[] {
    return this.calls.filter(({ tool }) => tool === 'TaskStop').map(({ task_id }) => task_id);
  }

  async step(command: string, output: Bash = {}, caller: Caller = {}) {
    await this.request([command], caller.agentId);
    return this.bash(command, output, caller);
  }

  async monitor(command: string, taskId: string | undefined) {
    await this.request([command]);
    return this.raise('tool.call', { tool: 'Monitor', command }, async () => ({ result: { taskId } }));
  }

  async stopTask(taskId: string, ran: Fields = { result: { task_id: taskId } }) {
    await this.request([]);
    return this.raise('tool.call', { tool: 'TaskStop', task_id: taskId }, async () => ran);
  }

  async request(commands: string[], agentId?: string) {
    const toolUses = commands.map((command) => ({ name: 'Bash', input: { command } }));
    const stream = this.raise('turn.step', { agentId }, async function* () {
      yield { kind: 'text' };
      return { toolUses };
    });
    for (;;) if ((await stream.next()).done) return;
  }

  bash(
    command: string,
    { stdout = '', exitCode = 0, taskId, isTooLarge = false }: Bash,
    { agentId, plugin }: Caller = {},
  ) {
    let ran: Fields = { result: { stdout, backgroundTaskId: taskId }, text: stdout };
    if (isTooLarge) {
      this.files.set('/results/large', stdout);
      const preview = `Full output saved to: /results/large\n\nPreview (first 2KB):\n${stdout.slice(0, 2000)}\n...`;
      ran = {
        result: { stdout: stdout.slice(0, 30_000), persistedOutputPath: '/results/large' },
        text: `<persisted-output>\n${preview}\n</persisted-output>`,
      };
    }
    if (exitCode !== 0) ran = { isError: true, text: `Exit code ${exitCode}\n${stdout}`, result: 'Error' };
    return this.raise('tool.call', { tool: 'Bash', command, agentId }, async () => ran, plugin);
  }

  async stop(block?: string) {
    let sent: Fields = {};
    const result = await this.raise('classic.Stop', {}, async (e) => {
      sent = e;
      return { block };
    });
    return { waited: sent.coral_waited_executions as Fields[] | undefined, block: result.block as string | undefined };
  }

  completeTurn(reason: string, agentId?: string) {
    return this.raise('turn.complete', { reason, agentId }, async () => ({ text: '' }));
  }

  async notify(taskId: string, output: string, exitCode = 0) {
    const ending =
      exitCode === 0
        ? '<status>completed</status>\n<summary>Background command "x" completed (exit code 0)</summary>'
        : `<status>failed</status>\n<summary>Background command "x" failed with exit code ${exitCode}</summary>`;
    return this.submit(taskId, ending, output);
  }

  async reachTimeLimit(taskId: string, output: string) {
    const summary = 'Background command "x" was stopped after reaching its background time limit';
    return this.submit(
      taskId,
      `<status>killed</status>\n<summary>${summary}</summary>\n<note>Do not restart.</note>`,
      output,
    );
  }

  async submit(taskId: string, fields: string, output?: string) {
    if (output !== undefined) this.files.set(`/tasks/${taskId}`, output);
    const file = output === undefined ? '' : `<output-file>/tasks/${taskId}</output-file>\n`;
    const text = `<task-notification>\n<task-id>${taskId}</task-id>\n${file}${fields}\n</task-notification>`;
    const result = await this.raise('prompt.submit', { text }, async (e) => e);
    return result.drop === undefined ? { delivered: true, note: result.context?.[0] as string | undefined } : result;
  }

  compose() {
    return this.raise('prompt.compose', {}, async () => ({ sections: [{ id: 'intro', text: '', scope: 'shared' }] }));
  }
}

const launchOf = (jobId: string, execution: number) =>
  formatLaunch({ kind: 'provider-session', jobId, launchState: 'running', requestedSeq: 1, epochKey: 'e' }, execution);
const launch = (...jobIds: string[]) => jobIds.map((jobId) => launchOf(jobId, 1)).join('\n');
const terminal = (
  jobId: string,
  outcome: JobTerminal['outcome'] = { kind: 'completed' },
  { label, execution = 1 }: { label?: string; execution?: number | null } = {},
) =>
  formatWaitTerminal(
    {
      type: 'terminal',
      jobId,
      execution: execution ?? undefined,
      seq: 1,
      resultPath: '/result.md',
      availability: { kind: 'available', resultPath: '/result.md' },
      result: { content: 'done', durationMs: 1, outcome },
      remainingJobIds: [],
      exitCode: 0,
    },
    null,
    false,
    { label },
  );
const resultOf = (jobId: string, execution: number | null) => terminal(jobId, undefined, { execution });
const interrupted = (jobIds: string[], allOutcome?: { kind: 'terminal'; code: number; precedingJobs: number }) =>
  formatWaitWaiting({ type: 'waiting', waitingJobIds: jobIds }, '42', jobIds, 'all', allOutcome);
/** What `coral-cli jobs release` prints for one answer of the coordinator. */
async function releaseOutput(answer: Partial<JobsReleaseResult>): Promise<string> {
  releaseJobs.mockResolvedValue({ released: [], unknown: [], terminal: [], ...answer });
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const cli = new Command();
  registerSessionCommands(cli, createBuiltInProviderRegistry());
  await cli.parseAsync(['jobs', 'release', A], { from: 'user' });
  const output = write.mock.calls.map(([chunk]) => String(chunk)).join('');
  write.mockRestore();
  return output;
}
const unnumbered = (launched: string) => launched.split('\n').slice(-2).join('\n');
const LEAD = 'Wait for completion with the command below.';
const waitFor = (...jobIds: string[]) => `coral-cli jobs wait ${jobIds.join(' ')} --all`;
const dropped = { drop: expect.any(String) };

describe('job-wait-mod', () => {
  let host: Host;
  beforeEach(async () => {
    vi.resetModules();
    // @ts-expect-error — hooks are self-contained ESM without declarations.
    const { register } = await import('../../../clients/hooks/job-wait-mod.mjs');
    host = new Host();
    register((event: string, ...rest: any[]) =>
      host.hooks.push({ event, matcher: rest.length > 1 ? rest[0] : {}, hook: rest.at(-1) }),
    );
  });

  it('should be the module the Claude hooks file names, and no other host should load one', () => {
    const hooksFile = (host: string) => JSON.parse(readFileSync(join('clients/hooks', `${host}.json`), 'utf8'));
    expect(hooksFile('claude').modules).toEqual(['./job-wait-mod.mjs']);
    expect(existsSync('clients/hooks/job-wait-mod.mjs')).toBe(true);
    for (const other of ['codex', 'copilot']) expect(hooksFile(other)).not.toHaveProperty('modules');
  });

  describe('starting a wait', () => {
    it('should wait once in the background at the first step boundary after the launch', async () => {
      const launched = await host.step('coral-cli codex x', { stdout: launch(A) });
      expect(launched.context).toEqual([expect.stringContaining(A)]);
      expect(host.calls).toEqual([]);
      await host.step('npm test');
      await host.step('npm test');
      expect(host.calls).toEqual([
        {
          tool: 'Bash',
          command: waitFor(A),
          description: expect.any(String),
          run_in_background: true,
          dangerouslyDisableSandbox: true,
          timeout: 7_200_000,
        },
      ]);
    });

    it('should leave a job alone at the boundary of the step that launched it', async () => {
      await host.request(['true']);
      const streaming = host.raise('turn.step', {}, async function* () {
        await host.bash('coral-cli codex x', { stdout: launch(A) });
        yield {};
        return { toolUses: [{ input: { command: 'coral-cli codex x' } }] };
      });
      while (!(await streaming.next()).done);
      expect(host.calls).toEqual([]);
    });

    it('should start one wait per project root from a single lookup', async () => {
      host.projects[B] = '/work/beta';
      await host.step('coral-cli codex x', { stdout: launch(A, B, C) });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A, C), waitFor(B)]);
      expect(host.processes).toHaveLength(1);
    });

    it.each([
      ['fails', () => Promise.reject(new Error('no coordinator'))],
      ['prints no list', async () => 'error: no coordinator'],
      ['prints unknown rows', async () => '[null]'],
    ])('should start one wait for all jobs when the project lookup %s', async (_how, listing) => {
      host.listing = listing;
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A, B)]);
    });

    it('should keep each wait within the CLI batch limit', async () => {
      const ids = Array.from(
        { length: MAX_WAIT_JOB_IDS + 1 },
        (_, index) => `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, '0')}`,
      );
      await host.step('coral-cli codex x', { stdout: launch(...ids) });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(...ids.slice(0, MAX_WAIT_JOB_IDS)), waitFor(ids.at(-1)!)]);
    });

    it('should start the wait at the end of the turn and name only the executions it started to the Stop guard', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      await host.step(`coral-cli jobs send ${B} -i more`, { stdout: launchOf(B, 2) });
      await host.request([]);
      expect(await host.stop()).toEqual({ waited: [{ jobId: B, execution: 2 }], block: undefined });
      expect(host.commands).toEqual([waitFor(A), waitFor(B)]);
      expect(await host.stop()).toEqual({ waited: undefined, block: undefined });
    });

    it.each(['error', 'refusal'])('should start the wait when the turn ends in %s', async (reason) => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.completeTurn('aborted');
      expect(host.calls).toEqual([]);
      await host.completeTurn(reason);
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should pick up a job whose launch ran in the background', async () => {
      await host.step('coral-cli codex x', { taskId: 'model-1' });
      expect(await host.notify('model-1', launch(A))).toEqual({ delivered: true });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should forget every job when the conversation is cleared', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      await host.step('coral-cli codex x', { stdout: `${launch(B)}\n${terminal(A)}` });
      await host.raise('session.end', { reason: 'clear' }, async (e) => e);
      expect(await host.stop()).toEqual({ waited: undefined, block: undefined });
      expect(host.commands).toEqual([waitFor(A)]);
      expect(await host.notify('task-1', terminal(A))).toEqual({ delivered: true });
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.stop();
      expect(host.commands).toEqual([waitFor(A), waitFor(A)]);
    });
  });

  describe('recognizing a launch', () => {
    it.each([
      [
        'a workflow',
        formatLaunch(
          { kind: 'workflow', workflowId: 'wf-1', jobId: A, launchState: 'queued', requestedSeq: 1, epochKey: 'e' },
          1,
        ),
      ],
      ['the first line alone', launch(A).split('\n')[0]],
      ['the last two lines alone', launch(A).split('\n').slice(1).join('\n')],
    ])('should accept %s', async (_what, stdout) => {
      await host.step('coral-cli x', { stdout });
      await host.stop();
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should accept a launch whose command failed afterwards', async () => {
      await host.step('coral-cli codex x && false', { stdout: launch(A), exitCode: 1 });
      await host.stop();
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should find a launch in the part of a large output the model was not shown', async () => {
      await host.step('make', { stdout: `${'x\n'.repeat(20_000)}${launch(A)}`, isTooLarge: true });
      await host.stop();
      expect(host.commands).toEqual([waitFor(A)]);
    });

    const detail = () => {
      const fixture = jobReadSurfaceFixture('queued');
      const text = formatJobDetail(fixture.store.loadJobDetailResponse(fixture.jobId)!);
      fixture.close();
      expect(text).toContain(`command=coral-cli jobs wait ${EXECUTION_JOB_ID}`);
      return text;
    };
    const refusal = () => {
      const refused = { state: 'refused', code: 'job_not_running', reason: 'The job ended.' } as any;
      const { text } = formatJobSendResult(A, refused);
      expect(text).toContain(`command=coral-cli jobs wait ${A}`);
      return text;
    };

    it.each([
      ['an inspected job', detail],
      ['the last line of an inspected job', () => detail().split('\n').at(-1)!],
      ['a refused request', refusal],
      ['a refused request piped through tail', () => refusal().split('\n').slice(-5).join('\n')],
      ['a command that names no job id', () => `${LEAD}\ncommand=coral-cli jobs wait $(reboot)`],
      ['a job id followed by more text', () => `${LEAD}\ncommand=coral-cli jobs wait ${A}; reboot`],
      ['a header with no job id', () => 'Provider job $(reboot) execution #1 running'],
    ])('should not wait because of %s', async (_what, stdout) => {
      expect(await host.step('coral-cli x 2>&1 | tail', { stdout: stdout() })).not.toHaveProperty('context');
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it('should ignore launches by a subagent or by another plugin', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) }, { agentId: 'agent-1' });
      await host.step('coral-cli codex x', { stdout: launch(B) }, { plugin: 'other' });
      await host.request(['true'], 'agent-1');
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it("should leave the main conversation's jobs alone at a subagent's step or end", async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.request(['true'], 'agent-1');
      await host.completeTurn('answer', 'agent-1');
      expect(host.calls).toEqual([]);
    });
  });

  describe("the model's own waits", () => {
    it.each([
      ['foreground', { stdout: terminal(A) }],
      ['failed', { stdout: terminal(A, { kind: 'provider_exit', code: 7 }), exitCode: 7 }],
      ['very long', { stdout: `${'progress\n'.repeat(5_000)}${terminal(A)}`, isTooLarge: true }],
    ])('should leave a job to a %s wait in the next step that collects it', async (_kind, output) => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(`cd "/x" && coral-cli jobs wait ${A} --embed`, output);
      await host.step('npm test');
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it.each([
      ['an abort', terminal(A, { kind: 'aborted', reason: 'user_abort' })],
      ['a failure', terminal(A, { kind: 'failed', causeRef: { seq: 1, stream: { kind: 'session', id: 's' } } })],
      ['a fault', terminal(A, { kind: 'job_fault', fault: { kind: 'wrapper_lost' } })],
      ['a workflow slot', terminal(A, { kind: 'completed' }, { label: `${A} (slot review (a))` })],
      [
        'a snapshot',
        formatWaitSnapshot({
          jobs: [
            {
              jobId: A,
              execution: 1,
              disposition: 'admitted',
              terminal: { contentPreview: '', diagnosticPreview: '' },
              progress: [],
            } as any,
          ],
          notices: [],
          cursor: null,
          remainingJobIds: [],
          exitCode: 0,
        }),
      ],
    ])('should count %s as a collected result', async (_kind, stdout) => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(`coral-cli jobs wait ${A}`, { stdout });
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it('should take over a job after a bounded wait returned without its result', async () => {
      const bounded = { stdout: interrupted([A]), exitCode: 75 };
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(`timeout --preserve-status 100 coral-cli jobs wait ${A}`, bounded);
      await host.step(`timeout --preserve-status 100 coral-cli jobs wait ${A} --cursor 42`, bounded);
      expect(host.calls).toEqual([]);
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should leave a job to a background wait until that wait ends without its result', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await host.step(`coral-cli jobs wait ${A} \\\n  ${B} --all`, { taskId: 'model-1' });
      await host.step('npm test');
      expect((await host.stop()).waited).toBeUndefined();
      expect(host.calls).toEqual([]);
      await host.notify('model-1', `${terminal(A)}\n${interrupted([B])}`, 75);
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(B)]);
    });

    it.each([
      ['its command ends', '<status>completed</status>\n<summary>Monitor "x" stream ended</summary>', interrupted([B])],
      [
        'its time runs out',
        '<summary>Monitor event: "x"</summary>\n<event>[Monitor expired after 5m.]</event>',
        undefined,
      ],
    ])('should leave a job to a Monitor wait until %s', async (_when, ending, output) => {
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await host.monitor(`coral-cli jobs wait ${A} ${B} --all`, 'monitor-1');
      await host.submit('monitor-1', `<summary>Monitor event: "x"</summary>\n<event>${terminal(A)}</event>`);
      await host.step('npm test');
      expect(host.calls).toEqual([]);
      await host.submit('monitor-1', ending, output);
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(B)]);
    });

    it.each([
      ['background', (command: string) => host.step(command, { taskId: 'model-1' })],
      ['Monitor', (command: string) => host.monitor(command, 'model-1')],
    ])('should take over the jobs of a %s wait the model stops', async (_kind, wait) => {
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await wait(`coral-cli jobs wait ${A} ${B} --all`);
      await host.stopTask('model-1', { isError: true, text: 'not running', result: 'Error: not running' });
      await host.step('npm test');
      expect(host.calls).toEqual([]);
      await host.stopTask('model-1');
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A, B)]);
    });

    it('should start its own wait when a Monitor result names no task', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.monitor(`coral-cli jobs wait ${A}`, undefined);
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it.each([
      ['quotes', `sleep 600; echo "x; coral-cli jobs wait ${A}"`],
      ['mentions', `sleep 600 # coral-cli jobs wait ${A}`],
    ])('should not leave a job to a background command that only %s a wait', async (_how, command) => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(command, { taskId: 'model-1' });
      expect(host.commands).toEqual([waitFor(A)]);
    });
  });

  describe('a job with several executions', () => {
    const armed = async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
    };

    it('should wait for an execution launched after the first result was collected', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(`coral-cli jobs wait ${A} && coral-cli jobs send ${A} -i more`, {
        stdout: `${terminal(A)}\n${launchOf(A, 2)}`,
      });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should wait for an unnumbered launch printed right after a result of the same job', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(`coral-cli jobs wait ${A} && coral-cli jobs send ${A} -i more | tail -2`, {
        stdout: `${resultOf(A, 1)}\n${unnumbered(launchOf(A, 2))}`,
      });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should wait for an unnumbered launch although the wait for the earlier execution ends after it', async () => {
      await armed();
      await host.step(`coral-cli jobs send ${A} -i more | tail -2`, { stdout: unnumbered(launchOf(A, 2)) });
      await host.notify('task-1', resultOf(A, 1));
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A), waitFor(A)]);
    });

    it('should keep the known ordinal of a later execution when an unnumbered wait ends', async () => {
      await host.step('coral-cli codex x | tail -2', { stdout: unnumbered(launch(A)) });
      await host.step('npm test');
      await host.step(`coral-cli jobs send ${A} -i more`, { stdout: launchOf(A, 2) });
      await host.notify('task-1', resultOf(A, 1));
      expect((await host.stop()).waited).toEqual([{ jobId: A, execution: 2 }]);
    });

    it("should still report the second execution after the first one's output is read again", async () => {
      await armed();
      await host.notify('task-1', resultOf(A, 1));
      await host.step(`coral-cli jobs send ${A} -i more`, { stdout: launchOf(A, 2) });
      await host.step('cat /tasks/task-1', { stdout: resultOf(A, 1) });
      expect(host.commands).toEqual([waitFor(A), waitFor(A)]);
      expect(await host.notify('task-2', resultOf(A, 2))).toEqual({ delivered: true });
    });

    it.each([
      ['launch and result are', `${launch(A)}\n${resultOf(A, 1)}`],
      ['launch is', launch(A)],
    ])("should keep waiting for the second execution when the first one's %s read again", async (_what, stdout) => {
      await host.step(`coral-cli jobs send ${A} -i more`, { stdout: launchOf(A, 2) });
      await host.bash('cat old', { stdout });
      expect((await host.stop()).waited).toEqual([{ jobId: A, execution: 2 }]);
    });

    it('should still report the first execution when a chained send and wait collected the second', async () => {
      await armed();
      await host.step(`coral-cli jobs send ${A} -i more && coral-cli jobs wait ${A}`, {
        stdout: `${launchOf(A, 2)}\n${resultOf(A, 2)}`,
      });
      expect(await host.notify('task-1', resultOf(A, 1))).toEqual({ delivered: true });
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should not settle an execution on a result that names none', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.bash('cat old', { stdout: resultOf(A, null) });
      await host.step('npm test');
      expect(host.commands).toEqual([waitFor(A)]);
      expect(await host.notify('task-1', resultOf(A, null))).toEqual({ delivered: true });
    });

    it.each([
      ['a mod wait covers', armed],
      [
        'a model task covers',
        async () => {
          await host.step('coral-cli codex x', { stdout: launch(A) });
          await host.step(`coral-cli jobs wait ${A}`, { taskId: 'model-1' });
        },
      ],
      [
        'was already collected',
        async () => {
          await host.step('coral-cli codex x', { stdout: launch(A) });
          await host.step(`coral-cli jobs wait ${A}`, { stdout: resultOf(A, 1) });
        },
      ],
    ])('should start nothing for a launch shown again that %s', async (_why, prepare) => {
      await prepare();
      const before = [...host.commands];
      expect(await host.step('cat launch.log', { stdout: launch(A) })).not.toHaveProperty('context');
      await host.step('npm test');
      await host.stop();
      expect(host.commands).toEqual(before);
    });
  });

  describe('dropping a notification', () => {
    beforeEach(async () => {
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await host.step('npm test');
    });

    it('should wake nobody for results the model already collected', async () => {
      await host.step(`coral-cli jobs wait $JOBS --all`, { stdout: `${terminal(A)}\n${terminal(B)}` });
      expect(await host.notify('task-1', `${terminal(A)}\n${terminal(B)}`)).toEqual(dropped);
    });

    it.each([
      ['a result the model has not seen', `${terminal(A)}\n${terminal(B)}`, 0],
      ['no word on one of its jobs', terminal(A), 1],
      ['no result at all', '', 1],
      ['a job aborted elsewhere', `${terminal(A)}\n${terminal(B, { kind: 'aborted', reason: 'user_abort' })}`, 1],
    ])('should deliver a wait that ended with %s', async (_what, output, exitCode) => {
      await host.step(`coral-cli jobs wait ${A}`, { stdout: terminal(A) });
      expect(await host.notify('task-1', output, exitCode)).toEqual({ delivered: true });
    });

    it.each([
      ['the preview shows every result', '', dropped],
      ['the preview leaves a result out', 'x\n'.repeat(2_000), { delivered: true }],
    ])('should judge a result too large for the model by its preview when %s', async (_what, between, expected) => {
      const logs = `${terminal(A)}\n${between}${terminal(B)}\n${'y\n'.repeat(20_000)}`;
      await host.step('cat *.log', { stdout: logs, isTooLarge: true });
      expect(await host.notify('task-1', `${terminal(A)}\n${terminal(B)}`)).toEqual(expected);
    });

    it('should not count results a background command only wrote to its file', async () => {
      await host.step('cat *.log', { taskId: 'model-1' });
      await host.notify('model-1', `${terminal(A)}\n${terminal(B)}`);
      expect(await host.notify('task-1', `${terminal(A)}\n${terminal(B)}`)).toEqual({ delivered: true });
    });

    it('should deliver once a Stop let the turn end while the wait was live', async () => {
      await host.step(`coral-cli jobs wait ${A} ${B} --all`, { stdout: `${terminal(A)}\n${terminal(B)}` });
      await host.stop();
      expect(await host.notify('task-1', interrupted([A, B]), 75)).toEqual(dropped);
      expect(await host.notify('task-2', `${terminal(A)}\n${terminal(B)}`)).toEqual({ delivered: true });
    });

    it('should still drop after a Stop that sent the model back', async () => {
      await host.step(`coral-cli jobs wait ${A} ${B} --all`, { stdout: `${terminal(A)}\n${terminal(B)}` });
      await host.stop('keep going');
      expect(await host.notify('task-1', `${terminal(A)}\n${terminal(B)}`)).toEqual(dropped);
    });

    it('should deliver a wait that ends while a Stop is still being judged', async () => {
      const results = `${terminal(A)}\n${terminal(B)}`;
      await host.step(`coral-cli jobs wait ${A} ${B} --all`, { stdout: results });
      let told: Fields = {};
      await host.raise('classic.Stop', {}, async () => {
        told = await host.notify('task-1', results);
        return {};
      });
      expect(told).toEqual({ delivered: true });
    });

    it('should deliver after an allowed Stop even when a later Stop sent the model back', async () => {
      await host.step(`coral-cli jobs wait ${A} ${B} --all`, { stdout: `${terminal(A)}\n${terminal(B)}` });
      await host.stop();
      await host.stop('keep going');
      expect(await host.notify('task-1', `${terminal(A)}\n${terminal(B)}`)).toEqual({ delivered: true });
    });

    it('should deliver unchanged when the output cannot be read', async () => {
      host.readLimit = 10;
      expect(await host.notify('task-1', interrupted([A, B]), 75)).toEqual({ delivered: true });
      expect(host.calls).toHaveLength(1);
    });

    it.each([
      ['drop', 'reads', true, dropped],
      ['deliver unchanged', 'ignores', false, { delivered: true }],
    ])(
      'should %s when Claude Code %s the offset into a large output',
      async (_what, _how, readsFromOffset, expected) => {
        host.readsFromOffset = readsFromOffset;
        const results = `${terminal(A)}\n${terminal(B)}`;
        await host.step(`coral-cli jobs wait ${A} ${B} --all`, { stdout: results });
        expect(await host.notify('task-1', `${'x'.repeat(host.readLimit)}\n${results}`)).toEqual(expected);
      },
    );
  });

  describe('a released or aborted job', () => {
    const release = `coral-cli jobs release ${A}`;
    const abort = `coral-cli jobs abort ${A}`;
    const aborted = formatAbortResult({ aborted: [A], notFound: [] });
    const ended = terminal(A, { kind: 'aborted', reason: 'user_abort' });
    const armed = async (...jobIds: string[]) => {
      await host.step('coral-cli codex x', { stdout: launch(...jobIds) });
      await host.step('npm test');
    };
    const refuseToStop = () => {
      const start = host.answer;
      host.answer = (input) => (input.tool === 'TaskStop' ? { isError: true, text: 'not running' } : start(input));
    };

    it.each([
      ['a release', release, () => releaseOutput({ released: [A] })],
      ['an abort', abort, () => aborted],
      ['a recorded abort', abort, () => formatAbortResult({ aborted: [A], stopRequested: [A], notFound: [] })],
    ])('should stop the wait after %s and wait again for the other jobs at once', async (_what, command, output) => {
      await armed(A, B);
      await host.step(command, { stdout: await output() });
      expect(host.stopped).toEqual(['task-1']);
      expect(host.commands).toEqual([waitFor(A, B), waitFor(B)]);
      await host.step('cat launch.log', { stdout: launch(A, B) });
      expect((await host.stop()).waited).toBeUndefined();
      expect(host.commands).toHaveLength(2);
    });

    it('should stop the wait when the release ran in the background', async () => {
      await armed(A);
      await host.step(release, { taskId: 'model-1' });
      await host.notify('model-1', await releaseOutput({ released: [A] }));
      expect(host.stopped).toEqual(['task-1']);
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should not wait again for a released job whose launch printed no ordinal', async () => {
      await host.step('coral-cli codex x | tail -2', { stdout: unnumbered(launch(A)) });
      await host.step('npm test');
      await host.step(release, { stdout: await releaseOutput({ released: [A] }) });
      await host.stop();
      expect(host.stopped).toEqual(['task-1']);
      expect(host.commands).toEqual([waitFor(A)]);
    });

    it('should start no wait for a job released in the next step', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step(release, { stdout: await releaseOutput({ released: [A] }) });
      await host.step('npm test');
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it.each([
      ['a numbered', launch(A)],
      ['an unnumbered', unnumbered(launch(A))],
    ])("should not take %s job over from the model's own wait once it is released", async (_what, stdout) => {
      await host.step('coral-cli codex x', { stdout });
      await host.step(`coral-cli jobs wait ${A}`, { taskId: 'model-1' });
      await host.step(release, { stdout: await releaseOutput({ released: [A] }) });
      await host.stopTask('model-1');
      await host.stop();
      expect(host.calls).toEqual([]);
    });

    it('should wait for the execution a job was given after its abort in the same command', async () => {
      await armed(A);
      await host.step(`${abort}; coral-cli jobs send ${A} -i redo`, { stdout: `${aborted}\n${launchOf(A, 2)}` });
      expect(host.stopped).toEqual(['task-1']);
      expect((await host.stop()).waited).toEqual([{ jobId: A, execution: 2 }]);
    });

    it.each([
      ['an unknown job', release, () => releaseOutput({ unknown: [A] })],
      ['a finished job', release, () => releaseOutput({ terminal: [A] })],
      ['a job that was not found', abort, () => formatAbortResult({ aborted: [], notFound: [A] })],
      ['a command that only quotes a release', `cat log # ${release}`, () => releaseOutput({ released: [A] })],
    ])('should keep waiting after %s', async (_what, command, output) => {
      await armed(A);
      await host.step(command, { stdout: await output() });
      await host.stop();
      expect(host.calls).toHaveLength(1);
    });

    it('should drop the end of a wait that outran its stop, unless another Stop relied on it', async () => {
      refuseToStop();
      await armed(A);
      await host.stop();
      await host.step(abort, { stdout: aborted });
      expect(await host.notify('task-1', ended, 1)).toEqual(dropped);

      await host.step(`coral-cli jobs send ${A} -i more`, { stdout: launchOf(A, 2) });
      await host.step('npm test');
      await host.step(abort, { stdout: aborted });
      await host.stop();
      expect(await host.notify(`task-${host.calls.length - 1}`, ended, 1)).toEqual({ delivered: true });
    });

    it('should still report the other jobs of a wait that outran its stop', async () => {
      refuseToStop();
      await armed(A, B);
      await host.step(abort, { stdout: aborted });
      expect(host.commands).toEqual([waitFor(A, B)]);
      expect(await host.notify('task-1', `${ended}\n${terminal(B)}`, 1)).toEqual({ delivered: true });
    });

    it('should tell the model to wait for the other jobs when the new wait is refused', async () => {
      await armed(A, B);
      host.verdict = { decision: 'deny' };
      await host.step(abort, { stdout: aborted });
      await host.step('npm test');
      expect(host.notes).toEqual([expect.stringContaining(`\`${waitFor(B)}\` yourself`)]);
    });
  });

  describe('an interrupted wait', () => {
    beforeEach(async () => {
      await host.step('coral-cli codex x', { stdout: launch(A, B) });
      await host.step('npm test');
    });

    it.each([
      ['continuation', interrupted([A, B]), `${waitFor(A, B)} --cursor 42`],
      [
        'remediation',
        `error\nremediation: ${new WaitResumeError('lost', [A, B], undefined, 'all').remediation}`,
        waitFor(A, B),
      ],
      ['admission failure', `Run ${waitFor(A, B)}\n`, waitFor(A, B)],
    ])('should run the printed %s exactly, without waking the model', async (_kind, output, command) => {
      expect(await host.notify('task-1', output, 75)).toEqual(dropped);
      expect(host.commands.slice(1)).toEqual([command]);
      expect(await host.notify('task-2', `${terminal(A)}\n${terminal(B)}`)).toEqual({ delivered: true });
    });

    it('should deliver results that arrived before the interruption', async () => {
      const failed = { kind: 'terminal', code: 7, precedingJobs: 0 } as const;
      const output = `${terminal(A, { kind: 'provider_exit', code: 7 })}\n${interrupted([B], failed)}`;
      const told = await host.notify('task-1', output, 75);
      expect(told).toEqual({ delivered: true, note: expect.stringContaining(`${B} are waited on again`) });
      expect(host.commands.slice(1)).toEqual([`${waitFor(B)} --all-outcome 7:0 --cursor 42`]);
      expect(await host.notify('task-2', terminal(B), 7)).toEqual({ delivered: true });
    });

    it('should start again for the jobs still running when the time limit stopped it', async () => {
      const told = await host.reachTimeLimit('task-1', `${terminal(A)}\n\n[killed]\n`);
      expect(told).toEqual({ delivered: true, note: expect.stringContaining(`${B} are waited on again`) });
      expect(await host.reachTimeLimit('task-2', '\n[killed]\n')).toEqual(dropped);
      expect(host.commands).toEqual([waitFor(A, B), waitFor(B), waitFor(B)]);
    });

    it('should stay responsible while its command is only said to wait for input', async () => {
      const notice =
        '<summary>Background command "x" appears to be waiting for interactive input</summary>\n</task-notification>\nLast output:\n<status>completed</status> Go on?';
      expect(await host.submit('task-1', notice, 'Would you like to go on?')).toEqual({ delivered: true });
      expect(await host.notify('task-1', interrupted([A, B]), 75)).toEqual(dropped);
      expect(host.calls).toHaveLength(2);
    });

    it.each([
      ['a job that itself exited 75', terminal(A, { kind: 'provider_exit', code: 75 }), 75],
      ['another exit code', interrupted([A, B]), 69],
      ['a continuation naming other jobs', interrupted([A, C]), 75],
      [
        'an argument this version does not know',
        `Run coral-cli jobs wait ${A} --all --later x to continue waiting.`,
        75,
      ],
      ['an argument that is no job id', 'Run coral-cli jobs wait $(reboot) --all to continue waiting.', 75],
    ])('should deliver and not resume after %s', async (_case, output, exitCode) => {
      expect(await host.notify('task-1', output, exitCode)).toEqual({ delivered: true });
      expect(host.calls).toHaveLength(1);
    });

    it.each([
      ['interruptions', () => host.notify(`task-${host.calls.length}`, interrupted([A, B]), 75), ' --cursor 42'],
      ['time limits', () => host.reachTimeLimit(`task-${host.calls.length}`, '[killed]'), ''],
    ])('should hand over to the model after repeated %s', async (_what, interrupt, rest) => {
      let told: Fields = {};
      while (told.delivered === undefined && host.calls.length < 20) told = await interrupt();
      expect(host.calls).toHaveLength(6);
      expect(told.note).toContain(`\`${waitFor(A, B)}${rest}\` yourself`);
      await host.step('npm test');
      expect((await host.stop()).block).toBeUndefined();
      expect(host.calls).toHaveLength(6);
    });
  });

  describe('a wait that cannot start', () => {
    const own = `\`${waitFor(A)}\` yourself`;

    it.each([
      ['a deny rule', () => (host.verdict = { decision: 'deny', reason: 'denied by rule' }), 'denied by rule'],
      ['a needed approval', () => (host.verdict = { decision: 'ask', reason: 'needs approval' }), 'needs approval'],
      ['Claude Code', () => (host.answer = () => ({ deny: 'session was stopped' })), 'session was stopped'],
      ['a failure', () => (host.answer = () => Promise.reject(new Error('no such tool')) as any), 'no such tool'],
      ['a host with no background tasks', () => (host.answer = () => ({ result: { stdout: '' } })), 'background'],
    ])('should tell the model once to wait itself when %s refuses', async (_who, refuse, reason) => {
      refuse();
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      await host.step('npm test');
      expect(host.notes).toEqual([expect.stringContaining(own)]);
      expect(host.notes[0]).toContain(reason);
      expect(await host.stop()).toEqual({ waited: undefined, block: undefined });
    });

    it.each(['deny', 'ask'])('should run nothing on a %s verdict about the exact call', async (decision) => {
      host.verdict = { decision };
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      expect(host.calls).toEqual([]);
      host.verdict = { decision: 'allow' };
      await host.step('coral-cli codex x', { stdout: launch(B) });
      await host.step('npm test');
      const [{ tool, ...input }] = host.calls as [Fields];
      expect(host.checks.at(-1)).toEqual({ tool, input });
      expect(input.dangerouslyDisableSandbox).toBe(true);
    });

    it('should count nothing as waited on when the wait would die with the final response', async () => {
      host.answer = ({ tool }) =>
        tool === 'Bash'
          ? { result: { stdout: '', backgroundTaskId: 'doomed', backgroundEndsWithFinalResponse: true } }
          : { result: { task_id: 'doomed' } };
      await host.step('coral-cli codex x', { stdout: launch(A) });
      const ended = await host.stop();
      expect(ended).toEqual({ waited: undefined, block: expect.stringContaining(own) });
      expect(host.calls.slice(1)).toEqual([{ tool: 'TaskStop', task_id: 'doomed' }]);

      await host.step('coral-cli codex x', { stdout: launch(B) });
      await host.step('npm test');
      expect(host.notes).toEqual([expect.stringContaining(`\`${waitFor(B)}\` yourself`)]);
      expect(await host.stop()).toEqual({ waited: undefined, block: undefined });
      expect(host.calls).toHaveLength(2);
    });

    it('should send the model back when the turn is ending', async () => {
      host.verdict = { decision: 'deny' };
      await host.step('coral-cli codex x', { stdout: launch(A) });
      expect((await host.stop('keep going')).block).toMatch(/^keep going\n\n/);
      expect((await host.stop()).block).toBeUndefined();
    });

    it('should tell the model again when Claude Code refuses the note', async () => {
      host.verdict = { decision: 'deny' };
      host.appended = { deny: 'policy' };
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      expect(host.notes).toEqual([]);
      expect((await host.stop()).block).toContain(own);
    });

    it('should hand the printed continuation to the model when a resume is refused', async () => {
      await host.step('coral-cli codex x', { stdout: launch(A) });
      await host.step('npm test');
      host.verdict = { decision: 'deny' };
      const told = await host.notify('task-1', interrupted([A]), 75);
      expect(told.note).toContain(`\`${waitFor(A)} --cursor 42\` yourself`);
    });
  });

  describe('guidance', () => {
    it('should add one session section', async () => {
      const { sections } = await host.compose();
      expect(sections.slice(1)).toEqual([
        { id: 'coral:job-waits', scope: 'session', text: expect.stringContaining('waited on for you') },
      ]);
    });

    it.each([
      ['a Coral provider child', { CORAL_CHILD: '1' }],
      ['another flavor', { CORAL_FLAVOR: 'dev' }],
    ])('should stay inert in %s', async (_where, env) => {
      Object.assign(host.env, env);
      expect((await host.compose()).sections).toHaveLength(1);
      expect(await host.step('coral-cli codex x', { stdout: launch(A) })).not.toHaveProperty('context');
      await host.stop();
      expect(host.calls).toEqual([]);
    });
  });
});
