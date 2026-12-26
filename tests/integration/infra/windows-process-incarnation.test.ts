import * as childProcess from 'node:child_process';
import { expect, it, vi } from 'vitest';

import { probeProcessIncarnation, probeProcessIncarnationAsync } from '#src/infra/node-process.js';

vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal<typeof childProcess>()) }));

it.runIf(process.platform === 'win32')(
  'preserves the exact handle FILETIME when falling back to the process table',
  () => {
    const pid = process.ppid;
    const direct = probeProcessIncarnation(pid);
    expect(direct).not.toBeNull();
    const exec = childProcess.execFileSync;
    const probe = vi.spyOn(childProcess, 'execFileSync').mockImplementationOnce((file, args, options) => {
      if (!Array.isArray(args)) throw new Error('Expected a PowerShell probe');
      const forced = args.map((arg: string) =>
        arg.replace(
          `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()`,
          "throw 'access denied'",
        ),
      );
      expect(forced).not.toEqual(args);
      return exec(file, forced, options);
    });
    try {
      expect(probeProcessIncarnation(pid)).toBe(direct);
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      probe.mockRestore();
    }
  },
);

it.runIf(process.platform === 'win32')(
  'reads the Windows System process without opening a process handle',
  async () => {
    const systemPid = 4;
    const identity = probeProcessIncarnation(systemPid);
    expect(identity).toMatch(/^win32:[1-9]\d{17}$/u);
    const terminate = vi.fn();
    expect(await probeProcessIncarnationAsync(systemPid, terminate)).toBe(identity);
    expect(terminate).not.toHaveBeenCalled();
  },
);
