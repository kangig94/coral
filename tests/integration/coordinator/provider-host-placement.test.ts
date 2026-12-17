import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeProcessLiveness, probeProcessIncarnation, type ProcessIncarnation } from '#src/infra/node-process.js';
import { terminateWindowsProcess } from '#src/infra/windows-coordinator-retirement.js';
import {
  CORAL_MAX_PROVIDER_PROXY_SETS_ENV,
  CORAL_PROVIDER_PROXY_SET_IDLE_MS_ENV,
} from '#src/coordinator/services/provider-proxy-set/capacity.js';
import { readHandoffCapsuleFile } from '#src/provider-proxy/handoff-capsule.js';
import { GUARDIAN_CONSTRUCTION_CONTAINMENT_SETTLED_EXIT_CODE } from '#src/provider-proxy/protocol.js';
import { createRealRuntime } from '#src/runtime/real.js';
import {
  assertBuildArtifactsAvailable,
  coordinatorFilesForHome,
  createPluginFixture,
  installNpmCodexFixture,
  providerFixtureEnv,
  spawnCoordinator,
  stopCoordinator,
  storeDbPathForHome,
  waitForDiscoveryRecord,
  type PluginFixture,
  type SpawnedCoordinator,
} from '#tests/integration/coordinator/helpers.js';
import { stopRecordedProcesses } from '#tests/support/stop-recorded-processes.js';
import { waitForCondition } from '#tests/support/wait-for-condition.js';

const PROXY_SET_SLOTS = 2;
const roots: string[] = [];
const workDirs: string[] = [];
const coordinators: SpawnedCoordinator[] = [];
const codexProcesses: { pid: number; incarnation: ProcessIncarnation | null }[] = [];
const homes: string[] = [];

/** Every proxy set's roles, read from the capsules that record them; a set outlives its coordinator. */
function proxyRoleProcesses(home: string): { pid: number; incarnation: ProcessIncarnation; leaf: string }[] {
  const runDir = coordinatorFilesForHome(home, 'prod').runDir;
  if (!existsSync(runDir)) return [];
  const storage = createRealRuntime('prod', { baseDir: join(home, '.coral') }).storage;
  return readdirSync(runDir)
    .filter((entry) => /^provider-1[0-9a-f]{23}\.handoff\.v[34]\.json$/u.test(entry))
    .flatMap((entry) => {
      const capsule = readHandoffCapsuleFile(join(runDir, entry), { storage, uid: process.getuid?.() ?? 0 });
      if (capsule === null || (capsule.version !== 3 && capsule.version !== 4)) return [];
      return [
        {
          pid: capsule.guardianPid,
          incarnation: capsule.guardianIncarnation,
          leaf: `set-${capsule.proxyInstanceId}/enforcers`,
        },
        {
          pid: capsule.reaperPid,
          incarnation: capsule.reaperIncarnation,
          leaf: `set-${capsule.proxyInstanceId}/enforcers`,
        },
        {
          pid: capsule.proxyPid,
          incarnation: capsule.proxyIncarnation,
          leaf: `set-${capsule.proxyInstanceId}/containment/proxy`,
        },
      ];
    });
}

afterEach(async () => {
  for (const workDir of workDirs.splice(0)) writeFileSync(join(workDir, 'release'), '');
  const proxyRoles = homes.splice(0).flatMap(proxyRoleProcesses);
  for (const coordinator of coordinators.splice(0)) await stopCoordinator(coordinator);
  await stopRecordedProcesses([...proxyRoles, ...codexProcesses.splice(0)], 'SIGKILL', 30_000);
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function testScopeRoot(unit: string, supervisorPid: number | undefined): string | null {
  if (supervisorPid !== undefined) {
    try {
      const membership = readFileSync(`/proc/${supervisorPid}/cgroup`, 'utf8');
      const group = membership
        .split('\n')
        .find((line) => line.startsWith('0::/'))
        ?.slice(3);
      const marker = `/${unit}`;
      const end = group?.indexOf(marker);
      if (group !== undefined && end !== undefined && end >= 0 && ['/', undefined].includes(group[end + marker.length]))
        return join('/sys/fs/cgroup', group.slice(0, end + marker.length));
    } catch {
      /* The exact fixture child may already have exited. */
    }
  }
  const manager = ['call', 'org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager'];
  const found = spawnSync('busctl', ['--user', ...manager, 'GetUnit', 's', unit], { encoding: 'utf8', timeout: 2_000 });
  if (found.status !== 0) return null;
  const object = found.stdout.match(/"([^"]+)"/)?.[1];
  if (object === undefined) throw new Error('Test scope GetUnit reply has no object path');
  const group = spawnSync(
    'busctl',
    ['--user', 'get-property', 'org.freedesktop.systemd1', object, 'org.freedesktop.systemd1.Scope', 'ControlGroup'],
    { encoding: 'utf8', timeout: 2_000 },
  );
  const path = group.stdout.match(/"(\/[^"]+)"/)?.[1];
  if (group.status !== 0 || path === undefined || !path.endsWith(`/${unit}`) || path.includes('..'))
    throw new Error(`Could not locate own test scope: ${unit}`);
  return join('/sys/fs/cgroup', path);
}

type World = Readonly<{ fixture: PluginFixture; home: string; env: Record<string, string> }>;

function createWorld(env: Record<string, string> = {}): World {
  const home = mkdtempSync(join(tmpdir(), 'coral-local-host-home-'));
  roots.push(home);
  homes.push(home);
  const binDir = join(home, 'bin');
  mkdirSync(binDir);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  writeFileSync(
    join(home, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'fake-access-token', account_id: 'fake-account-id' } }),
  );
  const fixture = join(process.cwd(), 'tests', 'fixtures', 'cwd-gated-codex-appserver.cjs');
  if (process.platform === 'win32') {
    installNpmCodexFixture(binDir, fixture);
  } else {
    copyFileSync(fixture, join(binDir, 'codex'));
    chmodSync(join(binDir, 'codex'), 0o755);
  }
  return {
    fixture: createPluginFixture(roots, { flavor: 'prod', accepts: 'bundled' }),
    home,
    env: {
      ...providerFixtureEnv(home, binDir),
      CORAL_BROKER_IDLE_MS: '200',
      [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: String(PROXY_SET_SLOTS),
      ...env,
    },
  };
}

async function runCli(
  world: World,
  cwd: string,
  args: string[],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const {
    CORAL_CHILD: _coralChild,
    CORAL_CHILD_PRINCIPAL_HANDLE: _childHandle,
    CORAL_JOB_ID: _jobId,
    CORAL_SESSION_ID: _sessionId,
    ...topLevelEnv
  } = process.env;
  const child = spawn(process.execPath, [join(world.fixture.root, 'bridge', 'coral-cli'), ...args], {
    windowsHide: true,
    timeout: 120000,
    cwd,
    env: { ...topLevelEnv, HOME: world.home, TMPDIR: world.home, ...world.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
  const status = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? -1));
  });
  expect(status, output).toBe(0);
  return output;
}

function parentPid(pid: number): number {
  if (process.platform === 'win32') {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Missing fixture PID');
    const parent = Number(
      execFileSync(
        join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop).ParentProcessId`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 },
      ),
    );
    if (!Number.isSafeInteger(parent) || parent <= 0)
      throw new Error(`Cannot determine the parent of fixture pid=${pid}`);
    return parent;
  }
  return Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[1]);
}

/** A provider host runs under its durable wrapper, so the wrapper's parent is the process that owns the host. */
function hostOwnerPid(codexPid: number): number {
  return parentPid(parentPid(codexPid));
}

function codexAccount(world: World, account: string | null): Readonly<Record<string, string>> {
  if (account === null) return {};
  const codexHome = join(world.home, `.codex-${account}`);
  if (!existsSync(codexHome)) {
    mkdirSync(codexHome);
    writeFileSync(
      join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'fake-access-token', account_id: `fake-account-${account}` } }),
    );
  }
  return { CODEX_HOME: codexHome };
}

async function launchHeldJob(
  world: World,
  account: string | null = null,
  previousWorkDir?: string,
): Promise<Readonly<{ workDir: string; jobId: string; codexPid: number }>> {
  const workDir = previousWorkDir ?? mkdtempSync(join(tmpdir(), 'coral-local-host-work-'));
  if (previousWorkDir === undefined) {
    roots.push(workDir);
    workDirs.push(workDir);
  } else rmSync(join(workDir, 'running'));
  writeFileSync(join(workDir, 'prompt.txt'), 'Hold the turn until released.');
  const output = await runCli(
    world,
    workDir,
    ['codex', '-i', join(workDir, 'prompt.txt')],
    codexAccount(world, account),
  );
  const jobId = output.match(/command=coral-cli jobs wait ([0-9a-f-]{36})\b/u)?.[1];
  if (jobId === undefined) throw new Error(`Launch reported no job id: ${output}`);
  // Report a terminal launch failure directly instead of timing out on a
  // marker that only a successfully initialized fixture can write.
  const db = new DatabaseSync(storeDbPathForHome(world.home, 'prod'), { readOnly: true });
  try {
    const job = db.prepare('SELECT phase, terminal FROM projection_jobs WHERE job_id = ?');
    await waitForCondition(() => {
      if (existsSync(join(workDir, 'running'))) return true;
      const row = job.get(jobId);
      if (row?.terminal) throw new Error(`Held job ended before provider startup (${row.phase}): ${row.terminal}`);
      return false;
    }, 60_000);
  } finally {
    db.close();
  }
  const codexPid = Number(readFileSync(join(workDir, 'running'), 'utf8'));
  codexProcesses.push({ pid: codexPid, incarnation: probeProcessIncarnation(codexPid) });
  return { workDir, jobId, codexPid };
}

describe('coordinator-local provider host retirement', () => {
  it.runIf(process.platform === 'win32')(
    'falls back locally after proxy startup failure and reuses the slot',
    async () => {
      assertBuildArtifactsAvailable();
      const world = createWorld({ [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: '1', CORAL_KB_ENABLE: '0' });
      const preloader = join(world.home, 'fail-proxy.cjs');
      const attempts = join(world.home, 'attempts.jsonl');
      // The same unmodified backend bundle runs all roles. Fail only the first proxy before it opens control.
      copyFileSync(join(process.cwd(), 'tests', 'fixtures', 'fail-first-proxy.cjs'), preloader);
      const coordinator = spawnCoordinator({
        fixture: world.fixture,
        home: world.home,
        tempRoots: roots,
        env: { ...world.env, NODE_OPTIONS: '--require=' + JSON.stringify(preloader) },
      });
      coordinators.push(coordinator);
      const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15000)).pid;
      const local = await launchHeldJob(world);
      const failed = readFileSync(attempts, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { role: string; pid: number });
      expect(failed.map((r) => r.role).sort()).toEqual([
        '--provider-guardian',
        '--provider-proxy',
        '--provider-reaper',
      ]);
      expect(Number(readFileSync(join(world.home, 'guardian-exit'), 'utf8'))).toBe(
        GUARDIAN_CONSTRUCTION_CONTAINMENT_SETTLED_EXIT_CODE,
      );
      expect(hostOwnerPid(local.codexPid)).toBe(coordinatorPid);
      await waitForCondition(() => failed.every(({ pid }) => observeProcessLiveness(pid) === 'absent'), 30000);
      writeFileSync(join(local.workDir, 'release'), '');
      expect(await runCli(world, local.workDir, ['jobs', 'wait', local.jobId])).toContain('completed');
      await waitForCondition(() => observeProcessLiveness(local.codexPid) === 'absent', 15000);
      const next = await launchHeldJob(world);
      const proxy = proxyRoleProcesses(world.home).find((role) => role.leaf.endsWith('/proxy'));
      expect(proxy).toBeDefined();
      expect(hostOwnerPid(next.codexPid)).toBe(proxy?.pid);
      writeFileSync(join(next.workDir, 'release'), '');
      expect(await runCli(world, next.workDir, ['jobs', 'wait', next.jobId])).toContain('completed');
    },
    180000,
  );

  it('should retire a local-placement codex host once its finished job is terminal', async () => {
    assertBuildArtifactsAvailable();
    const world = createWorld();
    const coordinator = spawnCoordinator({
      fixture: world.fixture,
      home: world.home,
      tempRoots: roots,
      env: world.env,
    });
    coordinators.push(coordinator);
    const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15_000)).pid;

    for (let held = 0; held < PROXY_SET_SLOTS; held += 1) await launchHeldJob(world, `held-${held}`);
    const local = await launchHeldJob(world, 'local');
    expect(hostOwnerPid(local.codexPid), 'every proxy slot is held, so placement falls back locally').toBe(
      coordinatorPid,
    );

    writeFileSync(join(local.workDir, 'release'), '');
    await runCli(world, local.workDir, ['jobs', 'wait', local.jobId]);

    await waitForCondition(() => observeProcessLiveness(local.codexPid) === 'absent', 15_000);
  }, 180_000);
});

describe('provider proxy set retirement', () => {
  it("should return an idle proxy set's slot so the next host is proxied rather than placed locally", async () => {
    assertBuildArtifactsAvailable();
    const world = createWorld({
      [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: '1',
      [CORAL_PROVIDER_PROXY_SET_IDLE_MS_ENV]: '500',
    });
    const coordinator = spawnCoordinator({
      fixture: world.fixture,
      home: world.home,
      tempRoots: roots,
      env: world.env,
    });
    coordinators.push(coordinator);
    const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15_000)).pid;

    const first = await launchHeldJob(world);
    expect(hostOwnerPid(first.codexPid), 'the only slot is free, so the first host is proxied').not.toBe(
      coordinatorPid,
    );
    const firstSet = proxyRoleProcesses(world.home);
    expect(firstSet).not.toHaveLength(0);
    writeFileSync(join(first.workDir, 'release'), '');
    await runCli(world, first.workDir, ['jobs', 'wait', first.jobId]);
    await waitForCondition(() => firstSet.every(({ pid }) => observeProcessLiveness(pid) === 'absent'), 30_000);

    let proxied = false;
    for (let attempt = 0; attempt < 3 && !proxied; attempt += 1) {
      const next = await launchHeldJob(world, 'next');
      proxied = hostOwnerPid(next.codexPid) !== coordinatorPid;
      if (proxied) break;
      writeFileSync(join(next.workDir, 'release'), '');
      await runCli(world, next.workDir, ['jobs', 'wait', next.jobId]);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    expect(proxied, 'the idle set returned the only slot').toBe(true);
  }, 180_000);
});

describe('provider proxy set sharing', () => {
  it('should serve one account in two work directories from one proxy set, each host in its own directory', async () => {
    assertBuildArtifactsAvailable();
    const world = createWorld({ [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: '1' });
    const coordinator = spawnCoordinator({
      fixture: world.fixture,
      home: world.home,
      tempRoots: roots,
      env: world.env,
    });
    coordinators.push(coordinator);
    const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15_000)).pid;

    const first = await launchHeldJob(world);
    const second = await launchHeldJob(world);

    expect(hostOwnerPid(first.codexPid)).not.toBe(coordinatorPid);
    expect(hostOwnerPid(second.codexPid), 'the second work directory shares the only set').toBe(
      hostOwnerPid(first.codexPid),
    );
    expect(second.codexPid).not.toBe(first.codexPid);
    for (const job of [first, second]) {
      const cwd =
        process.platform === 'win32' ? readFileSync(join(job.workDir, 'cwd'), 'utf8') : `/proc/${job.codexPid}/cwd`;
      expect(realpathSync(cwd)).toBe(realpathSync(job.workDir));
    }
  }, 180_000);
});

async function expectFailedHostJob(db: DatabaseSync, jobId: string, placement: 'local' | 'proxy'): Promise<void> {
  const job = db.prepare('SELECT phase, finishing, terminal FROM projection_jobs WHERE job_id = ?');
  await vi.waitFor(
    () => expect(job.get(jobId)).toMatchObject({ phase: 'error', finishing: 0, terminal: expect.any(String) }),
    { timeout: 30_000 },
  );
  const terminal = JSON.parse(String(job.get(jobId)?.terminal)) as {
    outcome: { kind: string; code?: number; note?: string; causeRef: { seq: number } };
  };
  if (placement === 'local') {
    expect(terminal.outcome).toMatchObject({
      kind: 'provider_exit',
      code: 1,
      note: expect.stringContaining(process.platform === 'win32' ? 'exited unexpectedly (exit ' : 'SIGKILL'),
    });
  } else {
    expect(terminal.outcome.kind).toBe('failed');
    expect(db.prepare('SELECT type FROM events WHERE seq = ?').get(terminal.outcome.causeRef.seq)).toMatchObject({
      type: 'job.provider_failed',
    });
  }
}

it.runIf(process.platform === 'win32').each(['local', 'proxy'] as const)(
  'replaces a killed Windows %s host mid-turn without disturbing the active proxy session',
  async (placement) => {
    assertBuildArtifactsAvailable();
    const world = createWorld({ [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: '1', CORAL_KB_ENABLE: '0' });
    const coordinator = spawnCoordinator({
      fixture: world.fixture,
      home: world.home,
      tempRoots: roots,
      env: world.env,
    });
    coordinators.push(coordinator);
    const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15000)).pid;
    const sibling = await launchHeldJob(world);
    const account = placement === 'local' ? 'local' : null;
    const doomed = await launchHeldJob(world, account);
    const proxy = proxyRoleProcesses(world.home).find((role) => role.leaf.endsWith('/proxy'));
    if (!proxy) throw new Error('Missing proxy for sibling session');
    expect(hostOwnerPid(sibling.codexPid)).toBe(proxy.pid);
    const owner = placement === 'local' ? coordinatorPid : proxy.pid;
    const wrapper = parentPid(doomed.codexPid);
    // A local wrapper owns its own job. Proxied hosts share the enforcers' job,
    // so fail only one app-server and check its wrapper and sibling separately.
    const target = placement === 'local' ? wrapper : doomed.codexPid;
    const incarnation = probeProcessIncarnation(target);
    if (!incarnation) throw new Error('Missing host process identity');
    expect(parentPid(wrapper)).toBe(owner);
    expect(doomed.codexPid).not.toBe(sibling.codexPid);
    const db = new DatabaseSync(storeDbPathForHome(world.home, 'prod'), { readOnly: true });
    try {
      const job = db.prepare('SELECT phase, finishing, terminal FROM projection_jobs WHERE job_id = ?');
      expect(job.get(doomed.jobId)).toMatchObject({ phase: 'running', finishing: 0 });
      expect(terminateWindowsProcess({ pid: target, incarnation })).toBe(true);
      await waitForCondition(
        () => [wrapper, doomed.codexPid].every((pid) => observeProcessLiveness(pid) === 'absent'),
        10000,
      );
      await expectFailedHostJob(db, doomed.jobId, placement);
      expect(job.get(sibling.jobId)).toMatchObject({ phase: 'running', finishing: 0 });
      expect(observeProcessLiveness(sibling.codexPid)).toBe('alive');
      const replacement = await launchHeldJob(world, account, doomed.workDir);
      expect(hostOwnerPid(replacement.codexPid)).toBe(owner);
      expect(probeProcessIncarnation(proxy.pid)).toBe(proxy.incarnation);
      writeFileSync(join(replacement.workDir, 'release'), '');
      expect(await runCli(world, replacement.workDir, ['jobs', 'wait', replacement.jobId])).toContain('completed');
      expect(job.get(replacement.jobId)).toMatchObject({ phase: 'completed', finishing: 0 });
      if (placement === 'local')
        await waitForCondition(() => observeProcessLiveness(replacement.codexPid) === 'absent', 15000);
      expect(job.get(sibling.jobId)).toMatchObject({ phase: 'running', finishing: 0 });
      writeFileSync(join(sibling.workDir, 'release'), '');
      expect(await runCli(world, sibling.workDir, ['jobs', 'wait', sibling.jobId])).toContain('completed');
      expect(job.get(sibling.jobId)).toMatchObject({ phase: 'completed', finishing: 0 });
    } finally {
      db.close();
    }
  },
  120000,
);

for (const placement of ['proxy', 'local'] as const) {
  it(`settles a killed ${placement} host mid-turn as provider failure without holding or disturbing its sibling`, async (context) => {
    if (process.platform !== 'linux') {
      console.warn('Skipping host failure-domain settlement integration: Linux is required');
      context.skip('Linux cgroup v2 is required');
    }
    const bus = spawnSync('busctl', ['--user', 'status'], { encoding: 'utf8', timeout: 2_000 });
    if (bus.error !== undefined || bus.status !== 0) {
      const reason = `busctl --user status unavailable: ${bus.error?.message ?? bus.stderr.trim()}`;
      console.warn(`Skipping host failure-domain settlement integration: ${reason}`);
      context.skip(reason);
    }
    assertBuildArtifactsAvailable();
    const world = createWorld({ [CORAL_MAX_PROVIDER_PROXY_SETS_ENV]: '1', CORAL_KB_ENABLE: '0' });
    const runDir = coordinatorFilesForHome(world.home, 'prod').runDir;
    const digest = createHash('sha256').update(runDir).digest('hex').slice(0, 20);
    const unit = `app-coral-prod-${digest}.scope`;
    let coordinator: SpawnedCoordinator | undefined;
    let coordinatorIdentity: { pid: number; incarnation: ProcessIncarnation | null } | null = null;
    let ownRoot: string | null = null;
    try {
      coordinator = spawnCoordinator({
        fixture: world.fixture,
        home: world.home,
        tempRoots: roots,
        env: world.env,
        supervised: true,
      });
      coordinators.push(coordinator);
      const coordinatorPid = (await waitForDiscoveryRecord(world.home, 'prod', 15_000)).pid;
      coordinatorIdentity = { pid: coordinatorPid, incarnation: probeProcessIncarnation(coordinatorPid) };
      ownRoot = testScopeRoot(unit, coordinator.child.pid);
      expect(ownRoot).not.toBeNull();
      const group = readFileSync(`/proc/${coordinatorPid}/cgroup`, 'utf8').trim();
      expect(group).toContain(`/${unit}/coordinator-`);
      expect(existsSync(ownRoot!)).toBe(true);
      const sibling = await launchHeldJob(world);
      const doomed = await launchHeldJob(world, placement === 'local' ? 'local' : null);
      const roles = proxyRoleProcesses(world.home);
      expect(roles).toHaveLength(3);
      for (const role of roles) {
        expect(readFileSync(`/proc/${role.pid}/cgroup`, 'utf8').trim()).toBe(
          `0::${join(ownRoot!, role.leaf).slice('/sys/fs/cgroup'.length)}`,
        );
      }
      expect(hostOwnerPid(doomed.codexPid)).toBe(
        placement === 'local' ? coordinatorPid : hostOwnerPid(sibling.codexPid),
      );
      const hostGroup = readFileSync(`/proc/${doomed.codexPid}/cgroup`, 'utf8').trim().slice(3);
      const hostLeaf = join('/sys/fs/cgroup', hostGroup);
      expect(hostLeaf.startsWith(placement === 'local' ? `${ownRoot}/host-` : `${ownRoot}/set-`)).toBe(true);
      expect(hostLeaf).toMatch(/\/host-[0-9a-f-]+$/u);
      const wrapperPid = parentPid(doomed.codexPid);
      expect(readFileSync(`/proc/${wrapperPid}/cgroup`, 'utf8').trim()).toBe(`0::${hostGroup}`);
      for (const pid of [wrapperPid, doomed.codexPid]) {
        expect(Number(readFileSync(`/proc/${pid}/oom_score_adj`, 'utf8'))).toBeGreaterThanOrEqual(500);
      }
      expect(readFileSync(join(hostLeaf, 'memory.oom.group'), 'utf8').trim()).toBe('1');
      writeFileSync(join(hostLeaf, 'cgroup.kill'), '1');
      const db = new DatabaseSync(storeDbPathForHome(world.home, 'prod'), { readOnly: true });
      try {
        await expectFailedHostJob(db, doomed.jobId, placement);
        expect(
          db.prepare('SELECT phase, finishing FROM projection_jobs WHERE job_id = ?').get(sibling.jobId),
        ).toMatchObject({ phase: 'running', finishing: 0 });
        expect(observeProcessLiveness(coordinatorPid)).toBe('alive');
        expect(observeProcessLiveness(sibling.codexPid)).toBe('alive');
        if (placement === 'local') {
          const replacement = await launchHeldJob(world, 'replacement-local');
          expect(hostOwnerPid(replacement.codexPid)).toBe(coordinatorPid);
          await vi.waitFor(() => expect(existsSync(hostLeaf)).toBe(false), { timeout: 5_000 });
          writeFileSync(join(replacement.workDir, 'release'), '');
          await runCli(world, replacement.workDir, ['jobs', 'wait', replacement.jobId]);
        }
        writeFileSync(join(sibling.workDir, 'release'), '');
        await runCli(world, sibling.workDir, ['jobs', 'wait', sibling.jobId]);
        expect(
          db.prepare('SELECT phase, finishing FROM projection_jobs WHERE job_id = ?').get(sibling.jobId),
        ).toMatchObject({ phase: 'completed', finishing: 0 });
      } finally {
        db.close();
      }
    } finally {
      ownRoot ??= testScopeRoot(unit, coordinator?.child.pid);
      if (ownRoot === null && coordinator !== undefined) {
        await stopCoordinator(coordinator);
        ownRoot = testScopeRoot(unit, coordinator.child.pid);
        if (ownRoot === null && coordinatorIdentity !== null) await stopRecordedProcesses([coordinatorIdentity]);
      }
      // Cleanup must never address a unit outside this test's temporary namespace.
      if (ownRoot !== null && ownRoot.endsWith(`/${unit}`)) {
        if (existsSync(join(ownRoot, 'cgroup.kill'))) writeFileSync(join(ownRoot, 'cgroup.kill'), '1');
        const root = ownRoot;
        await vi.waitFor(() => expect(existsSync(root)).toBe(false), { timeout: 5_000 });
      }
    }
  }, 120_000);
}
