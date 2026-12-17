import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';

import type { FailureDomainContainment } from './failure-domain.js';
import { sha256Hex } from './hash.js';
import type { RecordedProcessIdentity } from './process-containment.js';

// The proxy is detached. Its guardian and reaper hold non-inheritable handles to
// the same job, so losing a coordinator cannot release it. Losing both enforcers
// closes the last handle even if neither enforcer had time to run teardown.
// No executable, path, PID, or credential is interpolated into the script.
const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class CoralJob {
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public long PerProcessTime, PerJobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveLimit;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public uint Faults, Total, Active, Terminated;
  }
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, int size);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting value, int size, IntPtr length);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32", SetLastError=true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32", SetLastError=true)]
  static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint rights, bool inherit, uint options);
  [DllImport("kernel32")]
  static extern IntPtr GetCurrentProcess();

  static void Check(bool ok) { if (!ok) throw new Win32Exception(); }
  // Query and act on the same process handle, preserving all FILETIME bits.
  static IntPtr Pin(string identity, uint access) {
    string[] parts = identity.Split(':');
    IntPtr process = OpenProcess(access | 0x1000, false, int.Parse(parts[0]));
    Check(process != IntPtr.Zero);
    long created, exited, kernel, user;
    Check(GetProcessTimes(process, out created, out exited, out kernel, out user));
    if (created != long.Parse(parts[1])) throw new InvalidOperationException("Provider role changed");
    return process;
  }

  // All local handles are scoped to this one-shot helper process.
  public static string Bind(string name, string guardian, string reaper, string proxy) {
    IntPtr first = Pin(guardian, 0x40);
    IntPtr second = String.IsNullOrEmpty(reaper) ? IntPtr.Zero : Pin(reaper, 0x40);
    IntPtr payload = Pin(proxy, 0x101); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    Check(job != IntPtr.Zero && Marshal.GetLastWin32Error() != 183);
    var limits = new Limits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))));
    IntPtr copy;
    Check(DuplicateHandle(GetCurrentProcess(), job, first, out copy, 4, false, 0));
    if (second != IntPtr.Zero) Check(DuplicateHandle(GetCurrentProcess(), job, second, out copy, 4, false, 0));
    Check(AssignProcessToJobObject(job, payload));
    return "bound";
  }

  public static string Inspect(string name, bool terminate) {
    IntPtr job = OpenJobObject(terminate ? 8u : 4u, false, name);
    Check(job != IntPtr.Zero);
    if (terminate) {
      Check(TerminateJobObject(job, 1));
      return "terminated";
    }
    Accounting info;
    Check(QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
    return info.Active == 0 ? "absent" : "populated";
  }
}
'@
if ($env:CORAL_JOB_ACTION -eq 'bind') {
  [CoralJob]::Bind($env:CORAL_JOB_NAME,$env:CORAL_GUARDIAN,$env:CORAL_REAPER,$env:CORAL_PROXY)
} else {
  [CoralJob]::Inspect($env:CORAL_JOB_NAME,($env:CORAL_JOB_ACTION -eq 'terminate'))
}
`;

function identity({ pid, incarnation }: RecordedProcessIdentity): string {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^win32:[1-9]\d{17}$/u.test(incarnation))
    throw new Error('Invalid Windows provider role identity.');
  return `${pid}:${incarnation.slice(6)}`;
}

// Only the paired enforcers know the secret. Never open a pre-existing job
// when binding, or turn a failed open into an absence observation.
export function windowsProviderJob(secret: string, proxy: RecordedProcessIdentity) {
  const { domain, bind } = createJob(secret, proxy);
  return {
    domain,
    bind: (guardian: RecordedProcessIdentity, reaper: RecordedProcessIdentity) => bind(guardian, reaper),
  };
}

// The wrapper is the sole owner. Its handle cannot be inherited by the
// payload, so even an uncatchable termination releases the entire job.
export function bindWindowsWrapperJob(wrapper: RecordedProcessIdentity, payload: RecordedProcessIdentity) {
  const job = createJob(randomUUID(), payload);
  job.bind(wrapper);
  return job.domain;
}

function createJob(secret: string, proxy: RecordedProcessIdentity) {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/iu.test(root)) throw new Error('Cannot locate Windows System32.');
  const name = 'Local\\coral-provider-' + sha256Hex(JSON.stringify([secret, identity(proxy)]));
  const psHome = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  const powershell = win32.join(psHome, 'powershell.exe');
  function run(action: 'bind' | 'inspect' | 'terminate', env: NodeJS.ProcessEnv = {}) {
    return execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      // Add-Type needs the system modules and .NET compiler even when a local
      // provider's environment omits the profile and PowerShell module paths.
      env: {
        SystemRoot: root,
        windir: root,
        PSModulePath: win32.join(psHome, 'Modules'),
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        ...env,
        CORAL_JOB_ACTION: action,
        CORAL_JOB_NAME: name,
      },
      encoding: 'utf8',
      windowsHide: true,
      // Allow a cold compiler start at bind without slowing down teardown retries.
      timeout: action === 'bind' ? 10_000 : 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  const domain: FailureDomainContainment = {
    hasEntered: () => true,
    observe: () => {
      try {
        const kind = run('inspect');
        if (kind === 'absent' || kind === 'populated') return { kind };
      } catch {
        /* Unknown is never evidence of departure. */
      }
      return { kind: 'unknown', reason: 'Could not observe the Windows provider job.' };
    },
    kill: () => {
      try {
        if (run('terminate') === 'terminated') return { kind: 'entered' };
      } catch {
        /* Leave the cleanup obligation with the enforcers. */
      }
      return { kind: 'refused', errno: 'EIO' };
    },
  };
  return {
    domain,
    bind(guardian: RecordedProcessIdentity, reaper?: RecordedProcessIdentity) {
      if (
        run('bind', {
          CORAL_GUARDIAN: identity(guardian),
          CORAL_REAPER: reaper === undefined ? '' : identity(reaper),
          CORAL_PROXY: identity(proxy),
        }) !== 'bound'
      )
        throw new Error('Could not contain the Windows provider proxy.');
    },
  };
}
