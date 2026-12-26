import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  incarnationMayAuthorizeSignal,
  createRecordedProcessObserver,
  processIncarnationSchema,
  probeProcessIncarnation,
  probeProcessIncarnationAsync,
  processIncarnationProbeRegistrySize,
} from '#src/infra/node-process.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn(), execFileSync: vi.fn() }));

const sync = vi.mocked(execFileSync);
const asyncExec = vi.mocked(execFile);
const root = 'D:\\Windows Root';
const executable = root + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const pid = process.pid === 4321 ? 4322 : 4321;
const args = [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  expect.stringContaining(`[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()`),
];

describe('windows process incarnation', () => {
  beforeEach(() => {
    vi.stubEnv('SystemRoot', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('bounds the probe and preserves low FILETIME bits across PID reuse', () => {
    sync.mockReturnValueOnce('134419406074166803\r\n').mockReturnValueOnce('134419406074166804\r\n');
    expect(probeProcessIncarnation(pid, 'win32')).toBe('win32:134419406074166803');
    expect(probeProcessIncarnation(pid, 'win32')).toBe('win32:134419406074166804');
    expect(sync).toHaveBeenCalledWith(executable, args, expect.objectContaining({ timeout: 2_000, windowsHide: true }));
    expect(incarnationMayAuthorizeSignal('win32')).toBe(false);
  });

  it('rejects partial, malformed or ambiguous output and failed probes', () => {
    for (const raw of ['', '0', '13441940607416680', '1344194060741668030', '134419406074166803\n1', 'Access denied']) {
      sync.mockReturnValueOnce(raw);
      expect(probeProcessIncarnation(pid, 'win32')).toBeNull();
    }
    sync.mockImplementationOnce(() => {
      throw new Error('probe unavailable');
    });
    expect(probeProcessIncarnation(pid, 'win32')).toBeNull();
  });

  it('settles a reused live PID only on exact process table evidence when StartTime is inaccessible', () => {
    const recorded = { pid, incarnation: processIncarnationSchema.parse('win32:134419406074166803') };
    const observe = createRecordedProcessObserver({
      readIncarnation: (id) => probeProcessIncarnation(id, 'win32'),
      observeLiveness: () => 'alive',
    });
    sync.mockReturnValueOnce(`${pid}:134419406074166803`).mockReturnValueOnce(`${pid}:134419406074166804`);
    expect(observe(recorded)).toBe('alive');
    expect(observe(recorded)).toBe('absent');
    expect(sync.mock.calls[0][1]).toContainEqual(expect.stringContaining('NtQuerySystemInformation'));
    for (const raw of [`${pid + 1}:134419406074166804`, `${pid}:0`, `${pid}:134419406074166804\n1`]) {
      sync.mockReturnValueOnce(raw);
      expect(probeProcessIncarnation(pid, 'win32')).toBeNull();
    }
  });

  it('never resolves a probe from PATH or interpolates an invalid PID', async () => {
    for (const badPid of [-1, 0, 0.5, NaN, Infinity, 2 ** 31]) {
      expect(probeProcessIncarnation(badPid, 'win32')).toBeNull();
    }
    for (const badRoot of [undefined, '', 'relative']) {
      vi.stubEnv('SystemRoot', badRoot);
      expect(probeProcessIncarnation(pid, 'win32')).toBeNull();
      expect(await probeProcessIncarnationAsync(pid, vi.fn(), 'win32')).toBeNull();
    }
    expect(sync).not.toHaveBeenCalled();
    expect(asyncExec).not.toHaveBeenCalled();
  });

  it('uses the same command and token asynchronously and tracks the child until close', async () => {
    const child = new EventEmitter();
    type Callback = (error: Error | null, stdout: string, stderr: string) => void;
    asyncExec.mockImplementationOnce(((_file: string, _args: string[], _options: unknown, done: Callback) => {
      queueMicrotask(() => done(null, '134419406074166803\r\n', ''));
      return child;
    }) as unknown as typeof execFile);
    const terminate = vi.fn();
    try {
      expect(await probeProcessIncarnationAsync(pid, terminate, 'win32')).toBe('win32:134419406074166803');
      expect(asyncExec).toHaveBeenCalledWith(
        executable,
        args,
        expect.objectContaining({ windowsHide: true }),
        expect.any(Function),
      );
      expect(processIncarnationProbeRegistrySize()).toBe(1);
      expect(await probeProcessIncarnationAsync(pid, terminate, 'win32')).toBeNull();
      expect(asyncExec).toHaveBeenCalledOnce();
    } finally {
      child.emit('close');
    }
    expect(processIncarnationProbeRegistrySize()).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  });

  it('retries an unavailable self observation and shares only a successful token', async () => {
    sync.mockReturnValueOnce('').mockReturnValueOnce('134419406074166803');
    expect(probeProcessIncarnation(process.pid, 'win32')).toBeNull();
    expect(probeProcessIncarnation(process.pid, 'win32')).toBe('win32:134419406074166803');
    expect(probeProcessIncarnation(process.pid, 'win32')).toBe('win32:134419406074166803');
    expect(await probeProcessIncarnationAsync(process.pid, vi.fn(), 'win32')).toBe('win32:134419406074166803');
    expect(sync).toHaveBeenCalledWith(executable, expect.any(Array), expect.objectContaining({ timeout: 5_000 }));
    expect(sync).toHaveBeenCalledTimes(2);
    expect(asyncExec).not.toHaveBeenCalled();
  });
});
