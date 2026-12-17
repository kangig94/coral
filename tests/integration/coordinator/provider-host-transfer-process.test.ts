import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SupervisorEvidence } from '#tests/support/supervisor-evidence.js';
import type { SuccessionInterpositionPoint } from '#src/coordinator/succession/interposition.js';
import { CURRENT_STRICT_BUNDLE_MANIFEST_FILE } from '#src/infra/bundle-manifest-address.js';
import { observeProcessLiveness, probeProcessIncarnation, type ProcessIncarnation } from '#src/infra/node-process.js';
import { readUpgradeIntent } from '#src/infra/upgrade-intent.js';
import {
  HandoffCapsuleError,
  handoffCapsuleControllerBuildSetId,
  readHandoffCapsuleFile,
  type RedeemableHandoffCapsule,
} from '#src/provider-proxy/handoff-capsule.js';
import { createRealRuntime } from '#src/runtime/real.js';
import {
  assertBuildArtifactsAvailable,
  coordinatorFilesForHome,
  createPluginFixture,
  installNpmCodexFixture,
  providerFixtureEnv,
  readDiscoveryRecordForHome,
  spawnCoordinator,
  stopCoordinator,
  terminateChildProcess,
  waitForDiscoveryRecord,
  waitForProcessExit,
  type PluginFixture,
  type SpawnedCoordinator,
} from '#tests/integration/coordinator/helpers.js';
import { waitForCondition } from '#tests/support/wait-for-condition.js';
import { stopRecordedProcesses } from '#tests/support/stop-recorded-processes.js';

const roots: string[] = [];
const coordinators: SpawnedCoordinator[] = [];
const cliChildren: ChildProcess[] = [];
const hostProcesses: { pid: number; incarnation: ProcessIncarnation }[] = [];
const successors: { pid: number; incarnation: ProcessIncarnation | null }[] = [];

/** A probe can race the process it reads, so only an observed incarnation or an absent pid ends the wait. */
async function observedIncarnation(pid: number): Promise<ProcessIncarnation | null> {
  let incarnation: ProcessIncarnation | null = null;
  await waitForCondition(() => {
    incarnation = probeProcessIncarnation(pid);
    return incarnation !== null || observeProcessLiveness(pid) === 'absent';
  }, 10_000);
  return incarnation;
}

afterEach(async () => {
  await Promise.all(cliChildren.splice(0).map((cli) => terminateChildProcess(cli, 'SIGKILL')));
  for (const coordinator of coordinators.splice(0)) await stopCoordinator(coordinator);
  await stopRecordedProcesses(successors.splice(0), 'SIGTERM', 30_000);
  await stopRecordedProcesses(hostProcesses.splice(0), 'SIGKILL', 30_000);
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

type TransferWorld = Readonly<{
  home: string;
  projectRoot: string;
  prompt: string;
  state: string;
  env: Record<string, string>;
}>;

function installCodexFixture(bin: string, installation: 'native' | 'npm'): void {
  const fixture = join(process.cwd(), 'tests', 'fixtures', 'transfer-codex-appserver.cjs');
  if (installation === 'npm') {
    installNpmCodexFixture(bin, fixture);
    return;
  }
  if (process.platform !== 'win32') {
    copyFileSync(fixture, join(bin, 'codex'));
    chmodSync(join(bin, 'codex'), 0o755);
    return;
  }
  installWindowsFixture(bin, 'codex', fixture);
}

// Forward the original argument tail without reparsing or invoking a shell. Both
// protocols use the inherited streams, and the native entry waits for its child.
function installWindowsFixture(bin: string, name: 'codex' | 'claude', fixture: string): void {
  const source = join(bin, name + '.cs');
  writeFileSync(
    source,
    `using System;
using System.Diagnostics;
class Provider {
  static int Main() {
    var command = Environment.CommandLine;
    var end = command[0] == '"' ? command.IndexOf('"', 1) + 1 : command.IndexOf(' ');
    var info = new ProcessStartInfo(@"${process.execPath}", @"""${fixture}""" +
      (end < 0 ? "" : command.Substring(end)));
    info.UseShellExecute = false;
    using (var server = Process.Start(info)) {
      server.WaitForExit();
      return server.ExitCode;
    }
  }
}`,
    'utf8',
  );
  execFileSync(
    join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/codepage:65001', '/target:exe', '/out:' + join(bin, name + '.exe'), source],
    { windowsHide: true },
  );
}

type ClaudeInstallation = 'claude' | 'live-claude' | 'live-claude-tui';

function liveDirectory(key: string): string {
  const dir = process.env[key];
  if (!dir || !isAbsolute(dir) || !existsSync(dir)) throw new Error(`Provide an absolute test directory in ${key}.`);
  return dir;
}

function createTransferWorld(installation: 'native' | 'npm' | ClaudeInstallation = 'native'): TransferWorld {
  const workParent = installation === 'live-claude-tui' ? liveDirectory('CORAL_TEST_LIVE_CLAUDE_WORK') : tmpdir();
  const home = mkdtempSync(join(tmpdir(), 'coral-host-transfer-home-'));
  const projectRoot = mkdtempSync(join(workParent, 'coral-host-transfer-work-'));
  roots.push(home, projectRoot);
  const binDir = join(home, installation === 'npm' ? '한글 & npm' : 'bin');
  mkdirSync(binDir);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const state =
    installation === 'live-claude' || installation === 'live-claude-tui'
      ? join(projectRoot, '.claude')
      : join(home, installation === 'claude' ? '.fake-claude-state' : '.fake-codex-state');
  mkdirSync(state);
  const env = providerFixtureEnv(home, binDir);
  if (installation === 'claude') {
    installWindowsFixture(binDir, 'claude', join(process.cwd(), 'tests', 'fixtures', 'transfer-claude-print.cjs'));
    env.CORAL_CLAUDE_TRANSPORT = 'print';
  } else if (installation === 'live-claude' || installation === 'live-claude-tui') {
    env.PATH = [env.PATH, process.env.PATH].join(delimiter);
    env.CLAUDE_CONFIG_DIR = liveDirectory('CORAL_TEST_LIVE_CLAUDE_CONFIG');
    env.CORAL_CLAUDE_TRANSPORT = installation === 'live-claude-tui' ? 'tui' : 'print';
  } else {
    writeFileSync(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'fake-access-token', account_id: 'fake-account-id' } }),
    );
    installCodexFixture(binDir, installation);
  }
  const prompt = join(projectRoot, 'prompt.txt');
  writeFileSync(prompt, 'Keep working while the coordinator is replaced.');
  return {
    home,
    projectRoot,
    prompt,
    state,
    env,
  };
}

function startCli(fixture: PluginFixture, world: TransferWorld, args: string[]) {
  const {
    CORAL_CHILD: _coralChild,
    CORAL_CHILD_PRINCIPAL_HANDLE: _childHandle,
    CORAL_JOB_ID: _jobId,
    CORAL_SESSION_ID: _sessionId,
    ...topLevelEnv
  } = process.env;
  const child = spawn(process.execPath, [join(fixture.root, 'bridge', 'coral-cli'), ...args], {
    windowsHide: true,
    cwd: world.projectRoot,
    env: { ...topLevelEnv, HOME: world.home, TMPDIR: world.home, ...world.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cliChildren.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const completed = new Promise<number>((resolve, reject) => {
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${stdout}\n${stderr}`));
    }, 120_000);
    child.once('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(deadline);
      resolve(code ?? -1);
    });
  });
  return {
    stdout: () => stdout,
    output: () => `${stdout}${stderr}`,
    exited: () => child.exitCode !== null || child.signalCode !== null,
    completed,
  };
}

async function runCli(fixture: PluginFixture, world: TransferWorld, args: string[]): Promise<string> {
  const run = startCli(fixture, world, args);
  const status = await run.completed;
  expect(status, run.output()).toBe(0);
  return run.stdout();
}

function launchedJobId(output: string): string {
  const jobId = output.match(/command=coral-cli jobs wait ([0-9a-f-]{36})\b/u)?.[1];
  if (jobId === undefined) throw new Error(`Launch reported no job id: ${output}`);
  return jobId;
}

function buildSetIdOf(fixture: PluginFixture): string {
  return (
    JSON.parse(readFileSync(join(fixture.root, 'bridge', CURRENT_STRICT_BUNDLE_MANIFEST_FILE), 'utf8')) as {
      buildSetId: string;
    }
  ).buildSetId;
}

/** The one set the job runs in: its capsule is the durable half of the host's recovery grant. */
function readOnlyCapsule(home: string): Readonly<{ path: string; capsule: RedeemableHandoffCapsule }> | null {
  const runDir = coordinatorFilesForHome(home, 'prod').runDir;
  const paths = existsSync(runDir)
    ? readdirSync(runDir)
        .filter((entry) => /^provider-1[0-9a-f]{23}\.handoff\.v[34]\.json$/u.test(entry))
        .map((entry) => join(runDir, entry))
    : [];
  if (paths.length !== 1) return null;
  const storage = createRealRuntime('prod', { baseDir: join(home, '.coral') }).storage;
  const [path] = paths;
  const identity = () => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const before = process.platform === 'win32' ? identity() : undefined;
  try {
    const capsule = readHandoffCapsuleFile(path, { storage, uid: process.getuid?.() ?? 0 });
    return capsule === null || (capsule.version !== 3 && capsule.version !== 4) ? null : { path, capsule };
  } catch (error) {
    // Succession can replace the file while PowerShell verifies the ACL. Poll
    // for the new file, but always surface a failed check on the same file.
    if (
      before &&
      error instanceof HandoffCapsuleError &&
      (error.code === 'handoff_capsule_not_private' || error.code === 'handoff_capsule_unreadable')
    ) {
      const after = identity();
      if (!after || before.dev !== after.dev || before.ino !== after.ino) return null;
    }
    throw error;
  }
}

function recordHostProcesses(
  capsule: RedeemableHandoffCapsule,
): readonly { pid: number; incarnation: ProcessIncarnation }[] {
  const recorded = [
    { pid: capsule.guardianPid, incarnation: capsule.guardianIncarnation },
    { pid: capsule.reaperPid, incarnation: capsule.reaperIncarnation },
    { pid: capsule.proxyPid, incarnation: capsule.proxyIncarnation },
  ];
  hostProcesses.push(...recorded);
  return recorded;
}

function hostsAlive(recorded: readonly { pid: number; incarnation: ProcessIncarnation }[]): boolean {
  return recorded.every(({ pid, incarnation }) => probeProcessIncarnation(pid) === incarnation);
}

type StartedTurn = Readonly<{ threadId: string; turnId: string; pid: number }>;

function startedTurns(world: TransferWorld): StartedTurn[] {
  return readFileSync(join(world.state, 'turns.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as StartedTurn);
}

/** Starts the old build, launches one codex job, and waits until it runs inside an independently living host. */
async function startProxiedJob(world: TransferWorld): Promise<
  Readonly<{
    oldFixture: PluginFixture;
    old: SpawnedCoordinator;
    incumbentPid: number;
    jobId: string;
    hosts: readonly { pid: number; incarnation: ProcessIncarnation }[];
    server: { pid: number; incarnation: ProcessIncarnation };
    turn: StartedTurn;
    waiter: ReturnType<typeof startCli>;
  }>
> {
  const oldFixture = createPluginFixture(roots, {
    flavor: 'prod',
    version: '0.0.1',
    ...(process.platform === 'win32' ? {} : { backend: 'succession-interposition' as const }),
    accepts: 'bundled',
  });
  const old = spawnCoordinator({
    fixture: oldFixture,
    home: world.home,
    tempRoots: roots,
    env: world.env,
    supervised: true,
  });
  coordinators.push(old);
  const incumbent = await waitForDiscoveryRecord(world.home, 'prod', 15_000);
  const jobId = launchedJobId(await runCli(oldFixture, world, ['codex', '-i', world.prompt]));
  await waitForCondition(() => existsSync(join(world.state, 'turns.jsonl')), 60_000);
  let found: ReturnType<typeof readOnlyCapsule> = null;
  await waitForCondition(() => (found = readOnlyCapsule(world.home)) !== null, 30_000);
  if (found === null) throw new Error('The job did not run inside a provider host.');
  const capsule = (found as NonNullable<ReturnType<typeof readOnlyCapsule>>).capsule;
  expect(handoffCapsuleControllerBuildSetId(capsule)).toBe(buildSetIdOf(oldFixture));
  const hosts = recordHostProcesses(capsule);
  const waiter = startCli(oldFixture, world, ['jobs', 'wait', jobId, '--verbose']);
  await waitForCondition(() => waiter.stdout().includes('before-transfer'), 60_000);
  const [turn] = startedTurns(world);
  const codexPid = turn.pid;
  const codexIncarnation = await observedIncarnation(codexPid);
  if (codexIncarnation === null) throw new Error('Test server exited before transfer.');
  const server = { pid: codexPid, incarnation: codexIncarnation };
  hostProcesses.push(server);
  return { oldFixture, old, incumbentPid: incumbent.pid, jobId, hosts, waiter, server, turn };
}

/** Launches a newer compatible build as contender and waits until it serves as the old build's successor. */
async function upgradeTo(
  world: TransferWorld,
  incumbentPid: number,
): Promise<Readonly<{ newerFixture: PluginFixture; acceptedOwners: readonly string[] }>> {
  const crashMarker = world.env.CORAL_TEST_SUCCESSION_KILL_ONCE;
  const pauseMarker = world.env.CORAL_TEST_SUCCESSION_PAUSE_ONCE;
  const incumbent = pauseMarker ? await observedIncarnation(incumbentPid) : null;
  const newerFixture = createPluginFixture(roots, {
    flavor: 'prod',
    ...(process.platform !== 'win32' || crashMarker || pauseMarker
      ? { backend: 'succession-interposition' as const }
      : {}),
    accepts: 'bundled',
  });
  const contender = spawnCoordinator({
    fixture: newerFixture,
    home: world.home,
    tempRoots: roots,
    env: world.env,
    supervised: true,
  });
  coordinators.push(contender);
  const runDir = coordinatorFilesForHome(world.home, 'prod').runDir;
  try {
    if (pauseMarker) {
      // The contender can wait for the handoff. Interrupt the incumbent before
      // waiting for contender exit, while the first successor is still parked.
      await waitForCondition(() => existsSync(pauseMarker) && Number(readFileSync(pauseMarker, 'utf8')) > 0, 30_000);
      try {
        if (!incumbent || probeProcessIncarnation(incumbentPid) !== incumbent) {
          throw new Error('Incumbent changed before crash.');
        }
        expect(readDiscoveryRecordForHome(world.home, 'prod')?.pid).toBe(incumbentPid);
        expect(readUpgradeIntent(runDir)).toMatchObject({
          kind: 'readable',
          intent: {
            disposition: 'attempting',
            attemptChild: { pid: Number(readFileSync(pauseMarker, 'utf8')) },
            completionReceipt: null,
          },
        });
        await stopRecordedProcesses([{ pid: incumbentPid, incarnation: incumbent }]);
      } finally {
        writeFileSync(pauseMarker + '.release', 'resume');
      }
    }
    expect(await waitForProcessExit(contender, 30_000), contender.output()).toMatchObject({ code: 0 });
    await waitForCondition(() => {
      const discovery = readDiscoveryRecordForHome(world.home, 'prod');
      const intent = readUpgradeIntent(runDir);
      // A successor killed before acknowledgment can already have published
      // discovery and a completed receipt. Wait for the replacement's receipt.
      if (crashMarker) {
        const killed = existsSync(crashMarker) ? Number(readFileSync(crashMarker, 'utf8')) : 0;
        if (!killed || discovery?.pid === killed) return false;
      }
      return (
        discovery !== null &&
        discovery.pid !== incumbentPid &&
        intent.kind === 'readable' &&
        intent.intent.disposition === 'completed' &&
        intent.intent.completionReceipt?.successor.pid === discovery.pid &&
        intent.intent.completionReceipt.successor.instanceId === discovery.instanceId &&
        intent.intent.completionReceipt.successor.build.buildSetId === buildSetIdOf(newerFixture)
      );
    }, 30_000);
  } catch (error: unknown) {
    const launch = new SupervisorEvidence(runDir);
    try {
      throw new Error(
        `Provider transfer did not serve: ${JSON.stringify({
          launch: launch.read(),
          intent: readUpgradeIntent(runDir),
          discoveryPid: readDiscoveryRecordForHome(world.home, 'prod')?.pid,
          outputs: coordinators.map((coordinator) => coordinator.output()),
        })}`,
        { cause: error },
      );
    } finally {
      launch.close();
    }
  }
  const successor = readDiscoveryRecordForHome(world.home, 'prod');
  const intent = readUpgradeIntent(runDir);
  if (successor === null || intent.kind !== 'readable' || intent.intent.completionReceipt === null) {
    throw new Error('Successor did not serve.');
  }
  successors.push({ pid: successor.pid, incarnation: probeProcessIncarnation(successor.pid) });
  return {
    newerFixture,
    acceptedOwners: intent.intent.completionReceipt.acceptedObligations.map(({ owner }) => owner),
  };
}

async function capsuleNamesController(home: string, fixture: PluginFixture): Promise<void> {
  await waitForCondition(() => {
    const current = readOnlyCapsule(home)?.capsule;
    return current !== undefined && handoffCapsuleControllerBuildSetId(current) === buildSetIdOf(fixture);
  }, 30_000);
}

async function startClaudeHost(
  installation: ClaudeInstallation,
  version?: string,
  killAt?: SuccessionInterpositionPoint | 'incumbent-before-serving',
) {
  assertBuildArtifactsAvailable();
  const world = createTransferWorld(installation);
  if (killAt === 'incumbent-before-serving') {
    world.env.CORAL_TEST_SUCCESSION_PAUSE_ONCE = join(world.state, 'paused');
  } else if (killAt) {
    world.env.CORAL_TEST_SUCCESSION_KILL_ONCE = join(world.state, 'killed');
    world.env.CORAL_TEST_SUCCESSION_KILL_AT = killAt;
    world.env.CORAL_FIXTURE_SUCCESSION_LOG = join(world.state, 'succession.jsonl');
  }
  const fixture = createPluginFixture(roots, {
    flavor: 'prod',
    accepts: 'bundled',
    ...(version ? { version } : {}),
    ...(killAt === 'incumbent-release' ? { backend: 'succession-interposition' as const } : {}),
  });
  const requireFromBridge = createRequire(join(fixture.root, 'bridge', 'coral-claude-appserver.cjs'));
  expect(() => requireFromBridge.resolve('@lydell/node-pty')).toThrow(/Cannot find module/u);
  if (installation === 'live-claude-tui') {
    const prefix = liveDirectory('CORAL_TEST_LIVE_CLAUDE_PTY');
    for (const pkg of ['node-pty', `node-pty-win32-${process.arch}`]) {
      cpSync(join(prefix, 'node_modules', '@lydell', pkg), join(fixture.root, 'node_modules', '@lydell', pkg), {
        recursive: true,
      });
    }
    expect(requireFromBridge.resolve('@lydell/node-pty')).toContain('node-pty');
  }
  coordinators.push(
    spawnCoordinator({ fixture, home: world.home, tempRoots: roots, env: world.env, supervised: true }),
  );
  const incumbent = await waitForDiscoveryRecord(world.home, 'prod', 15_000);
  const state = (file: string) => readFileSync(join(world.state, file), 'utf8');
  const activeChild = async () => {
    await waitForCondition(() => existsSync(join(world.state, 'active')), 30_000);
    const pid = Number(state('active'));
    const incarnation = await observedIncarnation(pid);
    if (!incarnation) throw new Error('Claude exited before the turn was released.');
    const child = { pid, incarnation };
    hostProcesses.push(child);
    return child;
  };
  return { world, fixture, incumbentPid: incumbent.pid, state, activeChild };
}

async function expectSteeredResult(
  world: TransferWorld,
  serving: PluginFixture,
  waiter: ReturnType<typeof startCli>,
  jobId: string,
  expected: string,
) {
  expect(await waiter.completed, waiter.output()).toBe(0);
  expect(waiter.stdout()).toContain('read by the agent');
  const result = join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', '1', 'result.md');
  expect(readFileSync(result, 'utf8').trim()).toBe(expected);
  const detail = await runCli(serving, world, ['jobs', 'detail', jobId]);
  expect(detail).toMatch(/Execution #1\s+Phase: completed/u);
  expect(detail).not.toContain('Execution #2');
}

async function shutdownClaudeHost(world: TransferWorld, serving: PluginFixture) {
  const coordinator = readDiscoveryRecordForHome(world.home, 'prod');
  await runCli(serving, world, ['backend', 'shutdown']);
  // A shutdown acknowledgment can precede SQLite releasing the database on Windows.
  await waitForCondition(
    () =>
      (!coordinator || observeProcessLiveness(coordinator.pid) === 'absent') &&
      hostProcesses.every(({ pid }) => observeProcessLiveness(pid) === 'absent'),
    70_000,
  );
}

function installReadGate(dir: string) {
  const command = { type: 'command', command: 'node .claude/gate.cjs', timeout: 100 };
  const hooks = { PreToolUse: [{ matcher: 'Read', hooks: [command] }] };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks }));
  copyFileSync(join(process.cwd(), 'tests', 'fixtures', 'live-claude-read-gate.cjs'), join(dir, 'gate.cjs'));
  return { ready: join(dir, 'ready'), release: join(dir, 'release') };
}

function liveClaudePid(session: string, flag: '--session-id' | '--resume' | 'either'): number {
  expect(session).toMatch(/^[a-f0-9-]{36}$/u);
  const selector =
    flag === 'either'
      ? `(CommandLine LIKE '%--session-id ${session}%' OR CommandLine LIKE '%--resume ${session}%')`
      : `CommandLine LIKE '%${flag} ${session}%'`;
  const query = `Get-CimInstance Win32_Process -Filter "Name='claude.exe' AND ${selector}" | Select-Object -ExpandProperty ProcessId`;
  const pid = Number(
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `for ($i = 0; $i -lt 40; $i++) { $found = ${query}; if ($found) { $found; break }; Start-Sleep -Milliseconds 200 }`,
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 15_000 },
    ),
  );
  expect(pid).toBeGreaterThan(0);
  return pid;
}

describe('real-process provider host transfer', () => {
  it.runIf(process.platform === 'win32' && process.env.CORAL_TEST_LIVE_CLAUDE_TUI === '1')(
    'interrupts and resumes live Claude Code through the Windows PTY',
    async () => {
      const { world, fixture } = await startClaudeHost('live-claude-tui');
      const cli = (...args: string[]) => runCli(fixture, world, args);
      const { ready, release } = installReadGate(world.state);
      let resumedPid: number | undefined;
      try {
        const seed = randomUUID();
        writeFileSync(join(world.projectRoot, 'seed.txt'), randomUUID());
        const jobId = launchedJobId(
          await cli('claude', '-i', `Remember this code and reply with only the code: ${seed}. Use no tools.`),
        );
        const result = (execution: string) =>
          readFileSync(
            join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', execution, 'result.md'),
            'utf8',
          ).trim();
        expect(await cli('jobs', 'wait', jobId)).toContain('completed');
        expect(result('1')).toBe(seed);
        const capsule = readOnlyCapsule(world.home);
        if (!capsule) throw new Error('Missing provider host.');
        recordHostProcesses(capsule.capsule);
        expect(
          launchedJobId(
            await cli(
              'jobs',
              'send',
              jobId,
              '-i',
              'Use the Read tool on seed.txt in the current directory. Reply with its contents. Use no other tools.',
            ),
          ),
        ).toBe(jobId);
        await waitForCondition(() => existsSync(ready), 45_000);
        const session = readFileSync(ready, 'utf8');
        const interruptedPid = liveClaudePid(session, 'either');
        expect(await cli('jobs', 'abort', jobId)).toContain(jobId);
        const waiter = startCli(fixture, world, ['jobs', 'wait', jobId]);
        await waiter.completed;
        expect(waiter.output()).toContain('aborted');
        writeFileSync(release, '');
        await shutdownClaudeHost(world, fixture);
        expect(observeProcessLiveness(interruptedPid)).toBe('absent');
        coordinators.push(
          spawnCoordinator({ fixture, home: world.home, tempRoots: roots, env: world.env, supervised: true }),
        );
        await waitForDiscoveryRecord(world.home, 'prod', 15_000);
        expect(
          launchedJobId(
            await cli(
              'jobs',
              'send',
              jobId,
              '-i',
              'Do not use tools. Ignore the file. Reply with only the code from my very first message.',
            ),
          ),
        ).toBe(jobId);
        resumedPid = liveClaudePid(session, '--resume');
        expect(await cli('jobs', 'wait', jobId)).toContain('completed');
        expect(result('3')).toBe(seed);
        const detail = await cli('jobs', 'detail', jobId);
        expect(detail).toMatch(/Execution #2\s+Phase: aborted/u);
        expect(detail).toContain('Exit: aborted: signal_abort');
        expect(detail).toMatch(/Execution #3\s+Phase: completed/u);
        expect(detail).not.toContain('Execution #4');
      } finally {
        if (!existsSync(release)) writeFileSync(release, '');
        const remaining = readOnlyCapsule(world.home);
        if (remaining) recordHostProcesses(remaining.capsule);
        await shutdownClaudeHost(world, fixture);
        if (resumedPid) expect(observeProcessLiveness(resumedPid)).toBe('absent');
      }
    },
    240_000,
  );

  it.runIf(process.platform === 'win32' && process.env.CORAL_TEST_LIVE_CLAUDE === '1')(
    'steers a live Claude Code session after coordinator transfer',
    async () => {
      const { world, fixture, incumbentPid } = await startClaudeHost('live-claude', '0.0.1');
      let serving = fixture;
      const cli = (...args: string[]) => runCli(serving, world, args);
      const { ready, release } = installReadGate(world.state);
      try {
        const seed = randomUUID();
        writeFileSync(join(world.projectRoot, 'seed.txt'), seed);
        const jobId = launchedJobId(
          await cli(
            'claude',
            '-i',
            'Use the Read tool once on seed.txt in the current directory. Use no other tools. Reply with the file contents, following any additional instructions received during the read.',
          ),
        );
        const waiter = startCli(fixture, world, ['jobs', 'wait', jobId, '--verbose']);
        await waitForCondition(() => existsSync(ready) || waiter.exited(), 40_000);
        if (waiter.exited())
          throw new Error('Claude completed before entering the Read hook. Check the test profile and Git Bash.');
        const session = readFileSync(ready, 'utf8');
        const pid = liveClaudePid(session, '--session-id');
        const incarnation = await observedIncarnation(pid);
        if (!incarnation) throw new Error('Claude exited before transfer.');
        const capsule = readOnlyCapsule(world.home);
        if (!capsule) throw new Error('Missing provider host.');
        const hosts = recordHostProcesses(capsule.capsule);
        expect(handoffCapsuleControllerBuildSetId(capsule.capsule)).toBe(buildSetIdOf(fixture));
        const { newerFixture, acceptedOwners } = await upgradeTo(world, incumbentPid);
        serving = newerFixture;
        expect(buildSetIdOf(serving)).not.toBe(buildSetIdOf(fixture));
        expect(acceptedOwners).toEqual(expect.arrayContaining(['provider-proxy-sets', 'provider-operations']));
        await capsuleNamesController(world.home, serving);
        await waitForCondition(() => observeProcessLiveness(incumbentPid) === 'absent', 30_000);
        expect(hostsAlive([...hosts, { pid, incarnation }])).toBe(true);
        const suffix = randomUUID();
        await cli(
          'jobs',
          'send',
          jobId,
          '-i',
          `Reply with the seed.txt contents followed immediately by /${suffix}. No other text, no more tools.`,
        );
        expect(probeProcessIncarnation(pid)).toBe(incarnation);
        writeFileSync(release, '');
        await expectSteeredResult(world, serving, waiter, jobId, `${seed}/${suffix}`);
        await waitForCondition(() => observeProcessLiveness(pid) === 'absent', 10_000);
        expect(hostsAlive(hosts)).toBe(true);
      } finally {
        if (!existsSync(release)) writeFileSync(release, '');
        await shutdownClaudeHost(world, serving);
      }
    },
    240_000,
  );

  it
    .runIf(process.platform === 'win32')
    .each([
      'normal',
      'successor-before-serving',
      'successor-serving-acknowledgment',
      'incumbent-release',
      'incumbent-before-serving',
    ] as const)(
    'steers the same running Claude print turn through a successor without relaunching it (%s)',
    async (scenario) => {
      const killAt = scenario === 'normal' ? undefined : scenario;
      const { world, fixture, incumbentPid, state, activeChild } = await startClaudeHost('claude', '0.0.1', killAt);
      let serving = fixture;
      const cli = (...args: string[]) => runCli(serving, world, args);
      try {
        writeFileSync(join(world.state, 'transfer'), 'wait for a second message');
        const jobId = launchedJobId(await cli('claude', '-i', 'Wait for input.'));
        const waiter = startCli(fixture, world, ['jobs', 'wait', jobId, '--verbose']);
        const child = await activeChild();
        const session = state('session');
        await waitForCondition(() => waiter.stdout().includes('before-transfer'), 30_000);
        const capsule = readOnlyCapsule(world.home);
        if (!capsule) throw new Error('Claude did not run inside a provider host.');
        const hosts = recordHostProcesses(capsule.capsule);
        expect(handoffCapsuleControllerBuildSetId(capsule.capsule)).toBe(buildSetIdOf(fixture));

        const { newerFixture, acceptedOwners } = await upgradeTo(world, incumbentPid);
        serving = newerFixture;
        expect(buildSetIdOf(serving)).not.toBe(buildSetIdOf(fixture));
        expect(acceptedOwners).toEqual(expect.arrayContaining(['provider-proxy-sets', 'provider-operations']));
        if (killAt === 'incumbent-before-serving') {
          expect(readDiscoveryRecordForHome(world.home, 'prod')).toMatchObject({
            pid: Number(state('paused')),
            supervision: { purpose: 'succession', buildSetId: buildSetIdOf(serving) },
          });
        } else if (killAt) {
          const killed = Number(state('killed'));
          const successor = readDiscoveryRecordForHome(world.home, 'prod');
          if (!successor) throw new Error('No serving coordinator after coordinator crash.');
          expect(successor.pid).not.toBe(killed);
          expect(successor.supervision?.buildSetId).toBe(buildSetIdOf(serving));
          await waitForCondition(() => observeProcessLiveness(killed) === 'absent', 10_000);
          const events = state('succession.jsonl')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          const event = (pid: number, phase: 'enter' | 'leave') =>
            expect.objectContaining({ pid, point: killAt, phase });
          expect(events).toContainEqual(event(killed, 'enter'));
          expect(events).not.toContainEqual(event(killed, 'leave'));
          if (killAt === 'incumbent-release') {
            expect(killed).toBe(incumbentPid);
            expect(successor.supervision?.purpose).toBe('succession');
          } else if (killAt === 'successor-before-serving') {
            expect(successor.supervision?.purpose).toBe('succession');
            expect(events).toContainEqual(event(successor.pid, 'leave'));
          } else {
            expect(successor.supervision?.purpose).toBe('recovery');
          }
        }
        await capsuleNamesController(world.home, serving);
        await waitForCondition(() => observeProcessLiveness(incumbentPid) === 'absent', 30_000);
        expect(hostsAlive([...hosts, child])).toBe(true);
        await cli('jobs', 'send', jobId, '-i', 'after-transfer');
        await expectSteeredResult(world, serving, waiter, jobId, `steered ${session} ${child.pid} after-transfer`);
        await waitForCondition(() => observeProcessLiveness(child.pid) === 'absent', 10_000);
        expect(hostsAlive(hosts)).toBe(true);
      } finally {
        await shutdownClaudeHost(world, serving);
      }
    },
    240_000,
  );

  it.runIf(process.platform === 'win32')(
    'interrupts and resumes a Claude print session in a plugin without node-pty',
    async () => {
      const { world, fixture, state, activeChild } = await startClaudeHost('claude');
      const cli = (...args: string[]) => runCli(fixture, world, args);
      try {
        const jobId = launchedJobId(await cli('claude', '-i', 'Start a conversation.'));
        const result = (execution: string) =>
          readFileSync(
            join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', execution, 'result.md'),
            'utf8',
          ).trim();
        const first = await cli('jobs', 'wait', jobId);
        const capsule = readOnlyCapsule(world.home);
        if (!capsule) throw new Error('Claude did not run inside a provider host.');
        recordHostProcesses(capsule.capsule);
        expect(first).toContain('completed');
        const session = state('session');
        expect(result('1')).toBe(`created ${session}`);
        expect(launchedJobId(await cli('jobs', 'send', jobId, '-i', 'Wait for interruption.'))).toBe(jobId);
        const { pid } = await activeChild();
        expect(await cli('jobs', 'abort', jobId)).toContain(jobId);
        const waiter = startCli(fixture, world, ['jobs', 'wait', jobId]);
        await waiter.completed;
        expect(waiter.output()).toContain('aborted');
        expect(state('interrupted')).toBe(session);
        await waitForCondition(() => observeProcessLiveness(pid) === 'absent', 10_000);
        expect(launchedJobId(await cli('jobs', 'send', jobId, '-i', 'Resume.'))).toBe(jobId);
        expect(await cli('jobs', 'wait', jobId)).toContain('completed');
        expect(result('3')).toBe(`resumed ${session}`);
        const detail = await cli('jobs', 'detail', jobId);
        expect(detail).toMatch(/Execution #2\s+Phase: aborted/u);
        expect(detail).toContain('Exit: aborted: signal_abort');
        expect(detail).toMatch(/Execution #3\s+Phase: completed/u);
      } finally {
        await cli('backend', 'shutdown');
        await waitForCondition(
          () => hostProcesses.every(({ pid }) => observeProcessLiveness(pid) === 'absent'),
          70_000,
        );
      }
    },
    180_000,
  );

  it.runIf(process.platform === 'win32')(
    'interrupts only the requested turn on a shared Codex host after coordinator transfer',
    async () => {
      assertBuildArtifactsAvailable();
      const world = createTransferWorld();
      const first = await startProxiedJob(world);
      let serving = first.oldFixture;
      const cli = (...args: string[]) => runCli(serving, world, args);
      try {
        const secondId = launchedJobId(await cli('codex', '-i', 'Keep this independent turn running.'));
        expect(secondId).not.toBe(first.jobId);
        const second = startCli(serving, world, ['jobs', 'wait', secondId, '--verbose']);
        await waitForCondition(() => second.stdout().includes('before-transfer'), 60_000);

        // A shared proxy alone does not prove the jobs use the same app-server.
        const turns = startedTurns(world);
        expect(turns).toHaveLength(2);
        const survivor = turns[1];
        expect(survivor.pid).toBe(first.server.pid);
        expect(survivor.threadId).not.toBe(first.turn.threadId);
        expect(survivor.turnId).not.toBe(first.turn.turnId);
        expect(first.waiter.stdout()).toContain(first.turn.threadId);
        expect(second.stdout()).toContain(survivor.threadId);
        expect(hostsAlive([first.server])).toBe(true);

        const { newerFixture } = await upgradeTo(world, first.incumbentPid);
        serving = newerFixture;
        await capsuleNamesController(world.home, serving);
        await waitForCondition(() => observeProcessLiveness(first.incumbentPid) === 'absent', 30_000);
        expect(await cli('jobs', 'abort', first.jobId)).toContain(first.jobId);
        await first.waiter.completed;
        expect(first.waiter.output()).toContain('aborted');
        expect(readFileSync(join(world.state, `terminal-${first.turn.turnId}`), 'utf8')).toBe('interrupted');
        expect(existsSync(join(world.state, `terminal-${survivor.turnId}`))).toBe(false);
        expect(hostsAlive([...first.hosts, first.server])).toBe(true);

        // Only the surviving turn can emit fresh progress and its unique result.
        writeFileSync(join(world.state, `emit-${survivor.turnId}`), 'emit');
        await waitForCondition(() => second.stdout().includes('after-transfer'), 30_000);
        expect(first.waiter.output()).not.toContain('after-transfer');
        writeFileSync(join(world.state, `release-${survivor.turnId}`), 'release');
        expect(await second.completed, second.output()).toBe(0);
        expect(first.waiter.output()).not.toContain(survivor.threadId);
        expect(second.output()).not.toContain(first.turn.threadId);
        expect(second.stdout()).not.toContain('interrupted');
        expect(startedTurns(world)).toEqual(turns);
        expect(await cli('jobs', 'detail', first.jobId)).toMatch(/Execution #1\s+Phase: aborted/u);
        expect(await cli('jobs', 'detail', secondId)).toMatch(/Execution #1\s+Phase: completed/u);
        const result = (jobId: string) =>
          readFileSync(join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', '1', 'result.md'), 'utf8');
        expect(result(first.jobId)).not.toContain(survivor.turnId);
        expect(result(secondId).trim()).toBe(`done ${survivor.turnId}`);
      } finally {
        await cli('backend', 'shutdown');
      }
      await waitForCondition(() => hostProcesses.every(({ pid }) => observeProcessLiveness(pid) === 'absent'), 70_000);
    },
    240_000,
  );

  it.runIf(process.platform === 'win32')(
    'aborts and resumes the same npm Codex thread without running a batch shell',
    async () => {
      assertBuildArtifactsAvailable();
      const world = createTransferWorld('npm');
      const { oldFixture, jobId, waiter, turn } = await startProxiedJob(world);
      const cli = (...args: string[]) => runCli(oldFixture, world, args);
      try {
        expect(await cli('jobs', 'abort', jobId)).toContain(jobId);
        await waiter.completed;
        expect(waiter.output()).toContain('aborted');
        expect(readFileSync(join(world.state, `terminal-${turn.turnId}`), 'utf8')).toBe('interrupted');
        writeFileSync(join(world.state, 'complete-next'), 'resume');
        expect(launchedJobId(await cli('jobs', 'send', jobId, '-i', 'Continue the interrupted turn.'))).toBe(jobId);
        expect(await cli('jobs', 'wait', jobId)).toContain('completed');
        expect(readFileSync(join(world.state, 'resumed-thread'), 'utf8')).toBe(turn.threadId);
        expect(
          readFileSync(join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', '2', 'result.md'), 'utf8'),
        ).toContain('done');
        const detail = await cli('jobs', 'detail', jobId);
        expect(detail).toMatch(/Execution #1\s+Phase: aborted/u);
        expect(detail).toMatch(/Execution #2\s+Phase: completed/u);
      } finally {
        await cli('backend', 'shutdown');
      }
      await waitForCondition(() => hostProcesses.every(({ pid }) => observeProcessLiveness(pid) === 'absent'), 70_000);
    },
    180_000,
  );

  it('transfers a live host to a compatible build at once and keeps its job through startup recovery', async () => {
    assertBuildArtifactsAvailable();
    const world = createTransferWorld();
    const { oldFixture, incumbentPid, jobId, hosts, waiter, server, turn } = await startProxiedJob(world);

    expect(existsSync(join(world.home, '.coral', 'gen2', 'builds'))).toBe(false);

    const { newerFixture, acceptedOwners } = await upgradeTo(world, incumbentPid);
    expect(buildSetIdOf(newerFixture)).not.toBe(buildSetIdOf(oldFixture));
    expect(acceptedOwners).toEqual(expect.arrayContaining(['provider-proxy-sets', 'provider-operations']));
    await waitForCondition(() => observeProcessLiveness(incumbentPid) === 'absent', 30_000);

    // The host kept running under the same processes and its own build; only the controller changed.
    expect(hostsAlive(hosts)).toBe(true);
    await capsuleNamesController(world.home, newerFixture);
    expect(hostsAlive([server])).toBe(true);
    expect(startedTurns(world)).toEqual([turn]);
    expect(readOnlyCapsule(world.home)?.capsule.buildSetId).toBe(buildSetIdOf(oldFixture));

    writeFileSync(join(world.state, `emit-${turn.turnId}`), 'emit');
    await waitForCondition(() => waiter.stdout().includes('after-transfer'), 60_000);
    writeFileSync(join(world.state, `release-${turn.turnId}`), 'released');
    expect(await waiter.completed, waiter.output()).toBe(0);
    expect(waiter.stdout()).toContain('before-transfer');
    expect(waiter.stdout()).toContain('after-transfer');
    const detail = await runCli(newerFixture, world, ['jobs', 'detail', jobId]);
    expect(detail).toMatch(/completed/iu);
    expect(detail).not.toMatch(/interrupted/iu);
    expect(
      readFileSync(join(world.home, '.coral', 'exports', 'jobs', jobId, 'executions', '1', 'result.md'), 'utf8'),
    ).toContain(`done ${turn.turnId}`);
    expect(hostsAlive(hosts)).toBe(true);
    expect(existsSync(join(world.home, '.coral', 'gen2', 'builds'))).toBe(false);
    if (process.platform === 'win32') {
      await runCli(newerFixture, world, ['backend', 'shutdown']);
      await waitForCondition(() => hostProcesses.every(({ pid }) => observeProcessLiveness(pid) === 'absent'), 70_000);
    }
  }, 240_000);
});
