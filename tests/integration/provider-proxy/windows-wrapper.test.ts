import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createProviderHostContainmentReaper } from '#src/coordinator/live/provider-hosts/drain.js';
import { reapDurableCliProcess } from '#src/coordinator/services/recovery/actions.js';
import { recordChildRoleCustodyIntent } from '#src/infra/custody-process-ticket.js';
import { durableCliProcessRuntimeMetaSchema } from '#src/jobs/runtime-meta.js';
import { observeProcessLiveness, probeProcessIncarnation } from '#src/infra/node-process.js';
import { spawnProviderServerTransport } from '#src/providers/app-server-transport.js';
import { EXECUTION_ENV_ALLOWLIST, filterEnvironmentValues } from '#src/providers/execution-plan.js';
import { assertProviderHostPlatformSupported } from '#src/providers/host-admission.js';
import { createRealRuntime } from '#src/runtime/real.js';
import { waitForCondition } from '#tests/support/wait-for-condition.js';

// Exercise the shipped CJS entrypoint, including the second invocation for the gated root.
vi.mock('#src/runtime/wrapper-entrypoint.js', () => ({
  durableWrapperEntrypoint: () => join(process.cwd(), 'clients', 'build', 'coral-durable-wrapper.cjs'),
}));

const startDescendant = `
  const child = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(() => {}, 30000)'],
    { detached: true, windowsHide: true, stdio: 'ignore' });
  child.unref();
  const fs = require('node:fs');
  fs.writeFileSync('pids.tmp', JSON.stringify([process.pid, child.pid]));
  fs.renameSync('pids.tmp','pids');
`;

it.runIf(process.platform === 'win32')(
  'initializes and reaps a local provider and its detached descendant without a proxy',
  async () => {
    assertProviderHostPlatformSupported('win32');
    const root = mkdtempSync(join(tmpdir(), 'coral 로컬 '));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    vi.stubEnv('TEST_PARENT_ONLY', 'private');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const runtime = createRealRuntime('prod', { baseDir: join(root, '.coral') });
    const ticket = recordChildRoleCustodyIntent({
      runDir: root,
      epoch: 'local',
      owner: 'provider-host',
      operationId: 'local',
      capsule: null,
      nowMs: Date.now(),
      bindWithinMs: 30000,
      processGroupId: null,
    });
    // Keep the wrapper's own diagnostic when it exits before placement.
    // This fixture only spawns the controlled Node scripts below.
    let wrapperError = '';
    const handle = await spawnProviderServerTransport({
      runtime: {
        ...runtime,
        process: {
          ...runtime.process,
          spawn(options) {
            const child = runtime.process.spawn(options);
            child.stderr?.on('data', (chunk) => {
              wrapperError = (wrapperError + chunk.toString()).slice(-2000);
            });
            return child;
          },
        },
      },
      detached: true,
      generation: 1,
      options: {
        provider: 'test',
        // The wrapper must keep its own environment out of the filtered provider.
        exactEnv: {
          ...filterEnvironmentValues(process.env as Record<string, string>, EXECUTION_ENV_ALLOWLIST, 'win32'),
          CORAL_TEST_PROVIDER_ONLY: '한글',
          coral_custody_epoch: 'must not leak',
        },
        command: process.execPath,
        cwd: root,
        custodyTicket: JSON.stringify(ticket),
        args: [
          '-e',
          `
          const assert = require('node:assert/strict');
          assert.equal(process.env.TEST_PARENT_ONLY, undefined);
          assert.equal(process.env.CORAL_TEST_PROVIDER_ONLY, '한글');
          assert.equal(process.env.CORAL_CUSTODY_PROCESS_TICKET, undefined);
          assert.equal(process.env.CORAL_CUSTODY_EPOCH, undefined);
          ` +
            startDescendant +
            `
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const {id} = JSON.parse(line);
          console.log(JSON.stringify({id,result:{}}));
        });
      `,
        ],
        initializeRequest: { method: 'initialize', params: {} },
      },
      observeProviderResponse: () => {},
      acceptFailedSpawnCleanup: (hold) => ({
        kind: 'accepted',
        owner: 'provider-host-manager',
        settlement: hold.settled,
      }),
    }).catch((cause: unknown) => {
      throw new Error(`${String(cause)}\n${wrapperError}`, { cause });
    });
    if ('kind' in handle) throw new Error(`${handle.error.message}\n${wrapperError}`, { cause: handle.error });
    const identity = handle.containmentIdentity;
    try {
      const pids = JSON.parse(readFileSync(join(root, 'pids'), 'utf8')) as number[];
      expect(pids.map(observeProcessLiveness)).toEqual(['alive', 'alive']);
      expect(
        runtime.process.terminateWindowsProcess?.({ ...identity, incarnation: probeProcessIncarnation(process.pid)! }),
      ).toBe(false);
      expect(observeProcessLiveness(identity.pid)).toBe('alive');
      await createProviderHostContainmentReaper(runtime)(identity);
      await handle.finishCloseAfterReap();
      await waitForCondition(() => pids.every((pid) => observeProcessLiveness(pid) === 'absent'), 5000);
    } finally {
      if (observeProcessLiveness(identity.pid) === 'alive') handle.child.kill('SIGKILL');
    }
  },
  30000,
);

it.runIf(process.platform === 'win32').each(['exit', 'cancel'])(
  'contains a Windows durable CLI and its detached descendant (%s)',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'coral 작업 '));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const runtime = createRealRuntime('prod', { baseDir: join(root, '.coral') });
    const jobDir = join(root, 'job');
    runtime.storage.mkdirSync(jobDir, { recursive: true });
    const prompt = '한글 & | " % !\n';
    const arg = '한 글 " & %PATH%';
    const jobId = randomUUID();
    const ticket = recordChildRoleCustodyIntent({
      runDir: root,
      epoch: 'local',
      owner: 'durable-cli',
      operationId: jobId,
      capsule: null,
      nowMs: Date.now(),
      bindWithinMs: 30000,
      processGroupId: null,
    });
    const launch = await runtime.process.durable.launch({
      provider: 'codex',
      command: process.execPath,
      cwd: root,
      prompt,
      jobDir,
      custodyTicket: JSON.stringify(ticket),
      failureDomainName: 'job-test',
      envAdditions: { CORAL_TEST: '작업' },
      args: [
        '-e',
        startDescendant +
          (mode === 'cancel'
            ? 'setTimeout(()=>{},30000);'
            : `
        process.stdin.pipe(process.stdout);
        process.stderr.write(process.argv[1] + process.env.CORAL_TEST);
        process.exitCode=17;
      `),
        arg,
      ],
    });
    if (launch.disposition !== 'launched') throw new Error(launch.reason);
    const subject = launch.processSubject;
    try {
      await waitForCondition(() => existsSync(join(root, 'pids')));
      const pids = JSON.parse(readFileSync(join(root, 'pids'), 'utf8')) as number[];
      if (mode === 'exit') {
        expect(await runtime.process.durable.waitForExit(launch)).toMatchObject({ exitCode: 17, signal: null });
        expect(readFileSync(launch.stdoutPath, 'utf8')).toBe(prompt);
        expect(readFileSync(launch.stderrPath, 'utf8')).toBe(arg + '작업');
        expect(existsSync(join(jobDir, 'launch.v1.json'))).toBe(false);
        for (const path of [launch.stdoutPath, launch.stderrPath, join(jobDir, 'env.json')])
          expect(runtime.storage.hasPrivateFileAccessSync?.(path)).toBe(true);
      } else {
        expect(pids.map(observeProcessLiveness)).toEqual(['alive', 'alive']);
        const recovered = createRealRuntime('prod', { baseDir: join(root, '.coral') });
        const record = durableCliProcessRuntimeMetaSchema.parse({ jobId, ...subject });
        const outcome = await reapDurableCliProcess(recovered, record, new AbortController().signal);
        expect(outcome).toEqual({ kind: 'absence-confirmed' });
        await expect(runtime.process.durable.waitForExit(launch)).rejects.toThrow(
          'exited before the wrapper reported completion',
        );
      }
      await waitForCondition(
        () => [launch.pid, subject.childRoot.pid, ...pids].every((pid) => observeProcessLiveness(pid) === 'absent'),
        5000,
      );
    } finally {
      if (observeProcessLiveness(launch.pid) === 'alive') runtime.process.terminateWindowsProcess?.(subject);
    }
  },
  30000,
);

it.runIf(process.platform === 'win32')(
  'keeps a published durable job alive after the launching process exits',
  async () => {
    const jobDir = mkdtempSync(join(tmpdir(), 'coral-durable-parent-'));
    onTestFinished(() => rmSync(jobDir, { recursive: true, force: true }));
    const baseDir = join(jobDir, '.coral');
    const runtime = createRealRuntime('prod', { baseDir });
    const runtimeModule = pathToFileURL(join(process.cwd(), 'dist', 'runtime', 'real.js')).href;
    const options = {
      provider: 'codex',
      jobDir,
      cwd: jobDir,
      failureDomainName: 'job-test',
      command: process.execPath,
      args: [
        '-e',
        `
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (fs.existsSync('resume')) {
          clearInterval(timer);
          console.log('survived');
        }
      }, 50);
      setTimeout(() => process.exit(1), 20000).unref();
    `,
      ],
    };
    const parent = `
    import { createRealRuntime } from ${JSON.stringify(runtimeModule)};
    const runtime = createRealRuntime('prod', ${JSON.stringify({ baseDir })});
    const launch = await runtime.process.durable.launch(${JSON.stringify(options)});
    if (launch.disposition !== 'launched') throw new Error(launch.reason);
    process.stdout.write(JSON.stringify(launch.processSubject), () => process.exit(0));
  `;
    const report = execFileSync(process.execPath, ['--input-type=module', '-e', parent], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
    });
    const record = durableCliProcessRuntimeMetaSchema.parse({ ...JSON.parse(report), jobId: randomUUID() });
    try {
      for (const identity of [record, record.childRoot])
        expect(probeProcessIncarnation(identity.pid)).toBe(identity.incarnation);
      writeFileSync(join(jobDir, 'resume'), '');
      await waitForCondition(() =>
        [record, record.childRoot].every(({ pid }) => observeProcessLiveness(pid) === 'absent'),
      );
      expect(readFileSync(join(jobDir, 'stdout'), 'utf8').trim()).toBe('survived');
    } finally {
      if (observeProcessLiveness(record.pid) === 'alive') runtime.process.terminateWindowsProcess?.(record);
    }
  },
  30000,
);
