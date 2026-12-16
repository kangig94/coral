import { currentCoralStoreFormat } from '#src/store-format.js';
import { loadReleasedBuild } from '#tests/helpers/released-build.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JobLocationIndex } from '#src/jobs/location-index.js';
import type { JobDetailResponse } from '#src/jobs/records.js';
import { createRealRuntime } from '#src/runtime/real.js';
import { canonicalWorkDirWireSchema } from '#src/runtime/canonical-work-dir.js';

const runtime = createRealRuntime('prod', { baseDir: tmpdir() });
const directories: string[] = [];

function fixture(): { root: string; index: JobLocationIndex } {
  const root = mkdtempSync(join(tmpdir(), 'coral-red-job-location-'));
  directories.push(root);
  return { root, index: new JobLocationIndex(runtime, root, undefined, currentCoralStoreFormat().fingerprint) };
}

function terminalDetail(jobId: string): JobDetailResponse {
  const result = { content: 'done', outcome: { kind: 'completed' as const }, durationMs: 1 };
  return {
    status: {
      jobId,
      execution: 1,
      owner: { kind: 'provider-session', id: 'session-1' },
      sessionId: 'session-1',
      provider: 'claude',
      projectRoot: '/workspace/project',
      workDir: canonicalWorkDirWireSchema.parse(resolve('/workspace/project')),
      backendNamespace: 'test',
      jobKind: 'provider',
      phase: 'completed',
      updatedAt: '2026-09-25T00:00:00.000Z',
      result,
    },
    events: [
      {
        type: 'terminal',
        jobId,
        ...{ sessionId: 'session-1' },
        seq: 2,
        ts: '2026-09-25T00:00:00.000Z',
        result,
        usage: { inputTokens: 1 },
      },
    ],
    readiness: 'ready',
    exit: {
      ...result,
      diagnostics: {
        progressFaults: [{ kind: 'missing_launch_record' }],
        usage: { outputTokens: 2 },
        processExit: { exitCode: 0, signal: null },
        byteCounts: { stdout: 1, stderr: 0 },
      },
      endTime: '2026-09-25T00:00:00.000Z',
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('job location additive records', () => {
  it('decodes the frozen lifetime address and refuses an unknown addressing format', () => {
    const { root, index } = fixture();
    const jobId = 'lifetime-job';
    index.register(jobId, 'epoch-1', {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    index.recordTerminal(
      jobId,
      { ...terminalDetail(jobId), executionAddressing: 'lifetime' },
      join(root, 'result.md'),
      2,
    );
    expect(index.read(jobId)?.detail).toMatchObject({
      kind: 'recorded',
      value: { executionAddressing: 'lifetime', status: { execution: 1 } },
    });

    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(jobId).toString('base64url')}.json`);
    const record = JSON.parse(readFileSync(path, 'utf-8'));
    record.detail.executionAddressing = 'future-addressing';
    writeFileSync(path, JSON.stringify(record));

    expect(index.read(jobId)?.detail.kind).toBe('unreadable');
  });

  it.each(['', 'z.json'])('counts compaction file reads separately from enumeration after %j', async (afterId) => {
    const { root, index } = fixture();
    const subject = { projectRoot: '/workspace/project', workDir: '/workspace/project', jobKind: 'provider' as const };
    index.register('a', 'epoch-1', subject);
    index.register('b', 'epoch-1', subject);
    writeFileSync(join(root, 'job-locations.v1', 'jobs', 'ignored.tmp'), 'ignored');
    const record = vi.fn();

    await index.compactTerminalRecords(
      afterId,
      { canContinue: () => true, record: () => {}, observation: { record } },
      (operation) => operation(),
    );

    expect(record.mock.calls).toEqual([
      ['job-locations', { subjects: 2 }],
      ...Array.from({ length: afterId === '' ? 2 : 0 }, () => ['job-locations', { reads: 1 }]),
    ]);
  });

  it('counts every cold-scan file and each selected refresh at its read boundary', () => {
    const { root, index } = fixture();
    const subject = { projectRoot: '/workspace/project', workDir: '/workspace/project', jobKind: 'provider' as const };
    index.register('selected', 'epoch-1', subject);
    index.register('other', 'epoch-2', subject);
    writeFileSync(join(root, 'job-locations.v1', 'jobs', 'invalid.json'), 'invalid json');
    const record = vi.fn();

    expect(index.locationsFor('epoch-1', { record }).map((location) => location.jobId)).toEqual(['selected']);
    expect(record.mock.calls).toEqual(Array.from({ length: 4 }, () => ['job-locations', { reads: 1 }]));

    record.mockClear();
    expect(index.locationsFor('epoch-1', { record }).map((location) => location.jobId)).toEqual(['selected']);
    expect(record.mock.calls).toEqual([['job-locations', { reads: 1 }]]);
  });

  it('preserves unknown detail fields through an additive merge', () => {
    const { root, index } = fixture();
    const jobId = 'job-1';
    index.register(jobId, 'lineage-1:1', {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(jobId).toString('base64url')}.json`);
    const detail = terminalDetail(jobId);
    writeFileSync(
      path,
      `${JSON.stringify({
        ...JSON.parse(readFileSync(path, 'utf-8')),
        detail: {
          ...detail,
          futureRoot: 'keep',
          status: {
            ...detail.status,
            futureStatus: 'keep',
            owner: { ...detail.status.owner, futureOwner: 'keep' },
            result: {
              ...detail.status.result,
              futureResult: 'keep',
              outcome: { kind: 'completed', futureOutcome: 'keep' },
            },
          },
          events: [
            {
              ...detail.events[0],
              futureEvent: 'keep',
              result: {
                ...detail.status.result,
                futureEventResult: 'keep',
                outcome: { kind: 'completed', futureEventOutcome: 'keep' },
              },
              usage: { inputTokens: 1, futureUsage: 'keep' },
            },
          ],
          exit: {
            ...detail.exit,
            futureExit: 'keep',
            outcome: { kind: 'completed', futureExitOutcome: 'keep' },
            diagnostics: {
              ...detail.exit!.diagnostics,
              futureDiagnostics: 'keep',
              usage: { outputTokens: 2, futureDiagnosticUsage: 'keep' },
              processExit: { exitCode: 0, signal: null, futureProcessExit: 'keep' },
              byteCounts: { stdout: 1, stderr: 0, futureByteCounts: 'keep' },
              progressFaults: [{ kind: 'missing_launch_record', futureFault: 'keep' }],
            },
          },
        },
      })}\n`,
    );

    index.recordTerminal(jobId, detail, join(root, 'result.md'), 2);

    expect(JSON.parse(readFileSync(path, 'utf-8')).detail).toMatchObject({
      futureRoot: 'keep',
      status: { futureStatus: 'keep', result: { futureResult: 'keep' } },
      events: [{ futureEvent: 'keep', result: { futureEventResult: 'keep' } }],
      exit: { futureExit: 'keep', diagnostics: { futureDiagnostics: 'keep' } },
    });
    expect(index.read(jobId)?.detail).toMatchObject({
      kind: 'recorded',
      value: {
        futureRoot: 'keep',
        status: {
          futureStatus: 'keep',
          owner: { futureOwner: 'keep' },
          result: { futureResult: 'keep', outcome: { futureOutcome: 'keep' } },
        },
        events: [
          {
            futureEvent: 'keep',
            result: { futureEventResult: 'keep', outcome: { futureEventOutcome: 'keep' } },
            usage: { futureUsage: 'keep' },
          },
        ],
        exit: {
          futureExit: 'keep',
          outcome: { futureExitOutcome: 'keep' },
          diagnostics: {
            futureDiagnostics: 'keep',
            usage: { futureDiagnosticUsage: 'keep' },
            processExit: { futureProcessExit: 'keep' },
            byteCounts: { futureByteCounts: 'keep' },
            progressFaults: [{ futureFault: 'keep' }],
          },
        },
      },
    });
  });
  it('does not release a certified result whose existing artifact cannot be synced', () => {
    const { root, index } = fixture();
    const epochKey = 'lineage-1:1';
    const jobId = 'job-1';
    const resultPath = join(root, 'result.md');
    writeFileSync(resultPath, 'done\n');
    index.register(jobId, epochKey, {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    index.recordTerminal(jobId, terminalDetail(jobId), resultPath, 2);
    expect(index.certify(epochKey, 2)).not.toBeNull();
    vi.spyOn(runtime.storage, 'fdatasyncSync').mockImplementation(() => {
      throw new Error('sync failed');
    });

    expect(index.resultsReleased(epochKey)).toBe(false);
  });
  it('requires readable terminal detail both to certify and to release results', () => {
    const { root, index } = fixture();
    const epochKey = 'lineage-1:1';
    const jobId = 'job-1';
    const resultPath = join(root, 'result.md');
    writeFileSync(resultPath, 'done\n');
    index.register(jobId, epochKey, {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    index.recordTerminal(jobId, terminalDetail(jobId), resultPath, 2);
    expect(index.certify(epochKey, 2)).not.toBeNull();
    expect(index.resultsReleased(epochKey)).toBe(true);

    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(jobId).toString('base64url')}.json`);
    const record = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    writeFileSync(path, `${JSON.stringify({ ...record, detail: { futureFormat: true } })}\n`);

    expect(index.read(jobId)?.detail.kind).toBe('unreadable');
    expect(index.certify(epochKey, 2)).toBeNull();
    expect(index.resultsReleased(epochKey)).toBe(false);

    writeFileSync(path, `${JSON.stringify({ ...record, detail: { ...terminalDetail(jobId), exit: null } })}\n`);
    expect(index.read(jobId)?.detail.kind).toBe('unreadable');
    expect(index.certify(epochKey, 2)).toBeNull();
    expect(index.resultsReleased(epochKey)).toBe(false);
  });
  const certifiedEpoch = (jobCount: number) => {
    const { root, index } = fixture();
    const epochKey = 'lineage-1:1';
    const resultPaths = Array.from({ length: jobCount }, (_, job) => join(root, `result-${job}.md`));
    resultPaths.forEach((resultPath, job) => {
      const jobId = `job-${String(job).padStart(3, '0')}`;
      writeFileSync(resultPath, 'done\n');
      index.register(jobId, epochKey, {
        projectRoot: '/workspace/project',
        workDir: '/workspace/project',
        jobKind: 'provider',
      });
      index.recordTerminal(jobId, terminalDetail(jobId), resultPath, 2);
    });
    expect(index.certify(epochKey, 2)).not.toBeNull();
    return { index, epochKey, resultPaths };
  };

  it('keeps every planning batch when one job early in a large epoch is not released', async () => {
    const { index, epochKey, resultPaths } = certifiedEpoch(70);
    writeFileSync(resultPaths[0], '');

    await expect(index.resultsReleasedAsync(epochKey, new AbortController().signal)).resolves.toBe(false);
  });

  it.each(['planned', 'remembered'] as const)(
    'does not release a %s plan whose certificate is invalidated while its artifacts are forced',
    async (plan) => {
      const { index, epochKey, resultPaths } = certifiedEpoch(1);
      const signal = new AbortController().signal;
      if (plan === 'remembered') {
        await expect(index.resultsReleasedAsync(epochKey, signal)).resolves.toBe(true);
        writeFileSync(resultPaths[0], 'done again\n');
      }
      const force = runtime.storage.syncFileDataDurable.bind(runtime.storage);
      vi.spyOn(runtime.storage, 'syncFileDataDurable').mockImplementation(async (path) => {
        index.invalidateTerminalCertificate(epochKey);
        return force(path);
      });

      await expect(index.resultsReleasedAsync(epochKey, signal)).resolves.toBe(false);
    },
  );

  it('answers an aborted proof as unproven and remembers nothing', async () => {
    const { index, epochKey } = certifiedEpoch(1);
    const aborted = new AbortController();
    aborted.abort();
    await expect(index.resultsReleasedAsync(epochKey, aborted.signal)).resolves.toBe(false);

    const forced = vi.spyOn(runtime.storage, 'syncFileDataDurable');
    await expect(index.resultsReleasedAsync(epochKey, new AbortController().signal)).resolves.toBe(true);
    expect(forced).toHaveBeenCalled();
  });

  it('proves release off the event loop and forgets the proof once a planned record becomes unreadable', async () => {
    const { root, index } = fixture();
    const epochKey = 'lineage-1:1';
    const jobId = 'job-1';
    const resultPath = join(root, 'result.md');
    writeFileSync(resultPath, 'done\n');
    index.register(jobId, epochKey, {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    index.recordTerminal(jobId, terminalDetail(jobId), resultPath, 2);
    expect(index.certify(epochKey, 2)).not.toBeNull();
    const signal = new AbortController().signal;
    await expect(index.resultsReleasedAsync(epochKey, signal)).resolves.toBe(true);

    const forced = vi.spyOn(runtime.storage, 'syncFileDataDurable');
    const forcedSync = vi.spyOn(runtime.storage, 'fdatasyncSync');
    await expect(index.resultsReleasedAsync(epochKey, signal)).resolves.toBe(true);
    expect(index.resultsReleased(epochKey)).toBe(true);
    expect(forced).not.toHaveBeenCalled();
    expect(forcedSync).not.toHaveBeenCalled();

    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(jobId).toString('base64url')}.json`);
    const record = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    writeFileSync(path, `${JSON.stringify({ ...record, detail: { futureFormat: true } })}\n`);
    await expect(index.resultsReleasedAsync(epochKey, signal)).resolves.toBe(false);
  });
});

it.each(['revision', 'terminalHighWaterSeq'])('rejects an unsafe job-location certificate %s', (field) => {
  const { root, index } = fixture();
  const epochKey = 'lineage-1:1';
  expect(index.certify(epochKey, 0)).toMatchObject({ revision: 0, terminalHighWaterSeq: 0 });
  const path = join(root, 'job-locations.v1', 'epochs', runtime.ids.sha256(epochKey), 'certificate.v1.json');
  writeFileSync(
    path,
    JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), [field]: Number.MAX_SAFE_INTEGER + 1 }),
  );
  expect(() => index.certificate(epochKey)).toThrow();
});

it('refuses job-location revision exhaustion before persistence', () => {
  const { root, index } = fixture();
  const epochKey = 'lineage-1:1';
  index.invalidateTerminalCertificate(epochKey);
  const path = join(root, 'job-locations.v1', 'epochs', runtime.ids.sha256(epochKey), 'revision.v1.json');
  const raw = JSON.stringify({ version: 'v1', revision: Number.MAX_SAFE_INTEGER, futureField: true });
  writeFileSync(path, raw);
  expect(() => index.invalidateTerminalCertificate(epochKey)).toThrow(/exhausted/u);
  expect(readFileSync(path, 'utf8')).toBe(raw);
});

it('bounds terminal events and leaves an unchanged terminal and certificate unwritten', () => {
  const { root, index } = fixture();
  const jobId = 'bounded';
  index.register(jobId, 'epoch', {
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    jobKind: 'provider',
  });
  const detail = terminalDetail(jobId);
  detail.events.unshift({
    type: 'progress',
    jobId,
    ...{ sessionId: 'session-1' },
    seq: 1,
    ts: detail.status.updatedAt,
    message: 'progress',
    timing: {
      origin: 'launch' as const,
      originAt: '2026-09-25T00:00:00.000Z',
      emittedAt: '2026-09-25T00:00:00.000Z',
      elapsedMs: 1,
    },
  });
  index.recordTerminal(jobId, detail, join(root, 'result.md'), 2);
  expect(index.read(jobId)?.detail).toMatchObject({ kind: 'recorded', value: { events: [detail.events[1]] } });
  index.certify('epoch', 2);
  const write = vi.spyOn(runtime.storage, 'writeAtomicDurableSync');
  index.recordTerminal(jobId, detail, join(root, 'result.md'), 2);
  index.certify('epoch', 2);
  expect(write).not.toHaveBeenCalled();
});

it('compacts historical records in bounded resumable turns and preserves unresolved progress', async () => {
  const { root, index } = fixture();
  const progress = {
    type: 'progress' as const,
    jobId: 'a',
    sessionId: 'session-1',
    seq: 1,
    ts: '2026-09-25T00:00:00.000Z',
    message: 'progress',
    timing: {
      origin: 'launch' as const,
      originAt: '2026-09-25T00:00:00.000Z',
      emittedAt: '2026-09-25T00:00:00.000Z',
      elapsedMs: 1,
    },
  };
  const paths: string[] = [];
  for (const id of ['a', 'b', 'c']) {
    index.register(id, 'epoch', {
      projectRoot: '/workspace/project',
      workDir: '/workspace/project',
      jobKind: 'provider',
    });
    if (id !== 'c') index.recordTerminal(id, terminalDetail(id), join(root, id), 2);
    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(id).toString('base64url')}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const detail = terminalDetail(id);
    record.detail = { ...detail, futureField: 'retained', events: [{ ...progress, jobId: id }, ...detail.events] };
    if (id === 'c') {
      record.detail.status.phase = 'running';
      record.detail.exit = null;
      record.detail.events.pop();
    }
    writeFileSync(path, JSON.stringify(record));
    paths.push(path);
  }
  let operations = 0;
  const checkpoints: string[] = [];
  const next = await index.compactTerminalRecords(
    '',
    { canContinue: () => ++operations <= 1, record: () => {} },
    (operation) => operation(),
    (id) => checkpoints.push(id),
  );
  expect(next).not.toBe('');
  expect(checkpoints).toEqual([next]);
  expect(JSON.parse(readFileSync(paths[0], 'utf8')).detail).toMatchObject({
    futureField: 'retained',
    events: [{ type: 'terminal' }],
  });
  expect(JSON.parse(readFileSync(paths[1], 'utf8')).detail.events).toHaveLength(2);
  expect(
    await index.compactTerminalRecords(next, { canContinue: () => true, record: () => {} }, (operation) => operation()),
  ).toBe('');
  expect(JSON.parse(readFileSync(paths[1], 'utf8')).detail.events).toHaveLength(1);
  expect(JSON.parse(readFileSync(paths[2], 'utf8')).detail.events).toEqual([{ ...progress, jobId: 'c' }]);
  const write = vi.spyOn(runtime.storage, 'writeAtomicDurableSync');
  await index.compactTerminalRecords('', { canContinue: () => true, record: () => {} }, (operation) => operation());
  expect(write).not.toHaveBeenCalled();
});

it('durably refuses a damaged identity, advances past it, and retries it after readable evidence returns', async () => {
  const { root, index } = fixture();
  const paths: string[] = [];
  for (const jobId of ['a', 'b', 'c']) {
    index.register(jobId, 'epoch', { projectRoot: '/workspace', workDir: null, jobKind: 'provider' });
    index.recordTerminal(jobId, terminalDetail(jobId), join(root, jobId), 2);
    const path = join(root, 'job-locations.v1', 'jobs', `${Buffer.from(jobId).toString('base64url')}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.detail.events.unshift({
      type: 'progress',
      jobId,
      ...{ sessionId: 'session-1' },
      seq: 1,
      ts: '2026-09-25T00:00:00.000Z',
      message: 'earlier',
      timing: {
        elapsedMs: 0,
        origin: 'launch',
        originAt: '2026-09-25T00:00:00.000Z',
        emittedAt: '2026-09-25T00:00:00.000Z',
      },
    });
    writeFileSync(path, JSON.stringify(record));
    paths.push(path);
  }
  const original = readFileSync(paths[1], 'utf8');
  writeFileSync(paths[1], '{damaged');
  const outcomes: unknown[] = [];
  const budget = { canContinue: () => true, record: (outcome: unknown) => outcomes.push(outcome) };
  expect(await index.compactTerminalRecords('', budget, (operation) => operation())).toBe('');
  for (const path of [paths[0], paths[2]]) expect(JSON.parse(readFileSync(path, 'utf8')).detail.events).toHaveLength(1);
  expect(readFileSync(paths[1], 'utf8')).toBe('{damaged');
  const refusal = join(root, 'job-locations.v1', 'compaction-refusals.v1', 'Yg.json');
  expect(JSON.parse(readFileSync(refusal, 'utf8'))).toMatchObject({
    version: 'v1',
    reason: expect.stringContaining('daily retry'),
  });
  expect(outcomes).toContainEqual(expect.objectContaining({ subject: 'Yg.json', kind: 'kept' }));
  const write = vi.spyOn(runtime.storage, 'writeAtomicDurableSync');
  await index.compactTerminalRecords('', budget, (operation) => operation());
  expect(write).not.toHaveBeenCalled();
  writeFileSync(paths[1], original);
  await index.compactTerminalRecords('', budget, (operation) => operation());
  expect(JSON.parse(readFileSync(paths[1], 'utf8')).detail.events).toHaveLength(1);
  expect(runtime.storage.existsSync(refusal)).toBe(false);
});

it('isolates an unknown-location hold a newer build wrote', () => {
  const { root, index } = fixture();
  index.holdUnknownLocations('epoch', 'known hold', true);
  writeFileSync(
    join(root, 'job-locations.v1', 'epochs', runtime.ids.sha256('epoch'), 'unknown-locations.v1.json'),
    '{"version":"v99","reason":"future"}',
  );
  expect(index.unknownLocationHolds()).toEqual([
    expect.objectContaining({ retryScheduled: false, reason: expect.stringContaining('cannot be decoded') }),
  ]);
  expect(index.unknownLocationHold('epoch')).toContain('cannot be decoded');
});

it('observes another index writer even when the jobs directory mtime is restored', () => {
  const { root, index } = fixture();
  index.register('a', 'epoch', { projectRoot: '/workspace', workDir: '/workspace', jobKind: 'provider' });
  expect(index.locationsFor('epoch').map((item) => item.jobId)).toEqual(['a']);
  const directory = join(root, 'job-locations.v1', 'jobs');
  const lstat = runtime.storage.lstatSync.bind(runtime.storage);
  const mtimeNs = lstat(directory, { bigint: true }).mtimeNs;
  vi.spyOn(runtime.storage, 'lstatSync').mockImplementation((path, options) => {
    const stat = lstat(path, options);
    return path === directory
      ? { ...stat, mtimeNs, isDirectory: () => stat.isDirectory(), isFile: () => stat.isFile() }
      : stat;
  });
  const writer = new JobLocationIndex(runtime, root, undefined, currentCoralStoreFormat().fingerprint);
  writer.register('b', 'epoch', { projectRoot: '/workspace', workDir: '/workspace', jobKind: 'kb' });
  expect(
    index
      .locationsFor('epoch')
      .map((item) => item.jobId)
      .sort(),
  ).toEqual(['a', 'b']);
});

it('invalidates a decided certificate on another owner revision', () => {
  const { root, index } = fixture();
  index.register('a', 'epoch', { projectRoot: '/workspace', workDir: null, jobKind: 'provider' });
  index.recordTerminal('a', terminalDetail('a'), join(root, 'a'), 2);
  expect(index.certify('epoch', 2)?.jobIds).toEqual(['a']);
  expect(index.certificate('epoch')?.jobIds).toEqual(['a']);
  const writer = new JobLocationIndex(runtime, root, undefined, currentCoralStoreFormat().fingerprint);
  writer.register('b', 'epoch', { projectRoot: '/workspace', workDir: null, jobKind: 'provider' });
  expect(index.certificate('epoch')).toBeNull();
  writer.recordTerminal('b', terminalDetail('b'), join(root, 'b'), 2);
  writer.certify('epoch', 2);
  expect(index.certificate('epoch')?.jobIds).toEqual(['a', 'b']);
});

it('retains incremental nonterminal progress for the real rolled-back v0.10.17 reader', async () => {
  const { root, index } = fixture();
  const released = await loadReleasedBuild('v0.10.17', directories);
  index.register('live', 'epoch', {
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    jobKind: 'provider',
  });
  const value = terminalDetail('live');
  value.exit = null;
  value.status.phase = 'running';
  delete value.status.result;
  const timing = {
    origin: 'runtime',
    originAt: value.status.updatedAt,
    emittedAt: value.status.updatedAt,
    elapsedMs: 1,
  } as const;
  const progress = (seq: number, message: string) => ({
    type: 'progress' as const,
    jobId: 'live',
    sessionId: 'session-1',
    seq,
    ts: value.status.updatedAt,
    message,
    timing,
  });
  index.recordObserved('live', { ...value, events: [progress(1, 'first')] });
  index.recordObserved('live', { ...value, events: [progress(2, 'second')] });
  const rolledBack = new released.JobLocationIndex!(runtime, root);
  expect(rolledBack.read('live')?.detail).toMatchObject({
    kind: 'recorded',
    value: { events: [expect.objectContaining({ message: 'first' }), expect.objectContaining({ message: 'second' })] },
  });
});

it('discharges a released directory-only hold after complete absent inventory', () => {
  const { root, index } = fixture();
  index.holdUnknownLocations('retired', 'legacy hold', true);
  const path = join(root, 'job-locations.v1', 'epochs', runtime.ids.sha256('retired'), 'unknown-locations.v1.json');
  writeFileSync(path, JSON.stringify({ version: 'v1', reason: 'legacy hold' }));
  index.reconcileUnknownLocationHolds([]);
  expect(index.unknownLocationHolds()).toEqual([]);
});

it('resolves the hold and revision through the identity shared by lineage encodings', () => {
  const { root, index } = fixture();
  const full = JSON.stringify({ storeRoot: '/real/store', epoch: '7', lineageKey: 'lineage:7' });
  const alias = JSON.stringify({ storeRoot: '/alias/store', epoch: '7', lineageKey: 'lineage:7' });
  index.holdUnknownLocations(full, 'owner settled', false);
  index.register('job', full, { projectRoot: '/project', workDir: '/project', jobKind: 'provider' });
  const restarted = new JobLocationIndex(runtime, root, undefined, currentCoralStoreFormat().fingerprint);
  expect(restarted.unknownLocationHold(alias)).toBe('owner settled');
  expect(restarted.revision(alias)).toBe(index.revision(full));
  expect(restarted.locationsFor(alias).map((job) => job.jobId)).toEqual(['job']);
  restarted.clearUnknownLocations(alias);
  expect(index.unknownLocationHold(full)).toBeNull();
});

it('leaves release unproven when a certified job record cannot be read, and propagates a code defect', () => {
  const { root, index } = fixture();
  const epochKey = 'lineage-1:1';
  const resultPath = join(root, 'result.md');
  writeFileSync(resultPath, 'done\n');
  index.register('job-1', epochKey, {
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    jobKind: 'provider',
  });
  index.recordTerminal('job-1', terminalDetail('job-1'), resultPath, 2);
  expect(index.certify(epochKey, 2)).not.toBeNull();
  const read = vi.spyOn(index, 'read').mockImplementation(() => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  });
  expect(index.resultsReleased(epochKey)).toBe(false);
  read.mockImplementation(() => {
    throw new TypeError('defect');
  });
  expect(() => index.resultsReleased(epochKey)).toThrow(TypeError);
});

it.each(['execution', 'backendNamespace'] as const)('refuses to persist a detail without %s', (field) => {
  const { root, index } = fixture();
  const detail = terminalDetail('job');
  detail.status[field] = null;
  index.register('job', 'epoch', {
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    jobKind: 'provider',
  });
  expect(() => index.recordTerminal('job', detail, join(root, 'result.md'), 2)).toThrow(
    'requires an execution and backend namespace',
  );
  expect(index.read('job')?.detail.kind).toBe('absent');
});
