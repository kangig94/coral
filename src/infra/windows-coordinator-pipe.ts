import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';
import type { BuildFlavor } from './build-flavor.js';
import { sha256Hex } from './hash.js';

let sid: string | undefined;

function systemTool(...parts: string[]): string {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/iu.test(root)) throw new Error('Cannot locate Windows System32.');
  return win32.join(root, 'System32', ...parts);
}

function currentUserSid(): string {
  if (sid !== undefined) return sid;
  const identity = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 2000,
  });
  const match = /"(S-1-(?:\d+-)+\d+)"\s*$/u.exec(identity);
  if (!match) throw new Error('Cannot determine the Windows coordinator user SID.');
  sid = match[1];
  return sid;
}

const prefix = '\\\\.\\pipe\\coral-coordinator-';
const providerPrefix = '\\\\.\\pipe\\coral-provider-';

export function windowsProviderPipe(runDir: string, identityHash: string): string {
  const root = win32.resolve(runDir).replace(/\\+$/u, '').toLowerCase();
  return providerPrefix + sha256Hex(JSON.stringify([currentUserSid(), root, identityHash]));
}

export function windowsCoordinatorPipe(runDir: string, flavor: BuildFlavor): string {
  const root = win32.resolve(runDir).replace(/\\+$/u, '').toLowerCase();
  return prefix + sha256Hex(JSON.stringify([currentUserSid(), root, flavor]));
}

export function windowsRetirementPipe(launchId: string, pid: number, incarnation: string): string {
  return prefix + sha256Hex(JSON.stringify([currentUserSid(), 'retire', launchId, pid, incarnation]));
}

export function isWindowsCoordinatorPipe(path: string): boolean {
  return process.platform === 'win32' && path.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(path.slice(prefix.length));
}

// Install an explicit DACL before the listener is published. The ACL applies
// to all instances of this name, including subsequent accepts by libuv.
const protectPipe = `
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$adminOwner = $identity.Owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)
$rights = [IO.Pipes.PipeAccessRights]'ReadWrite,ReadPermissions,ChangePermissions'
if ($adminOwner) { $rights = $rights -bor [IO.Pipes.PipeAccessRights]::TakeOwnership }
$p = [IO.Pipes.NamedPipeClientStream]::new('.', $env:CORAL_PIPE_NAME, $rights,
  [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
try {
  $p.Connect(1000)
  $acl = $p.GetAccessControl()
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
  if ($owner -ne $sid) {
    # An elevated token can default newly created objects to Administrators.
    if (!$adminOwner -or $owner -ne $identity.Owner) { throw 'Wrong pipe owner' }
    $acl.SetOwner($sid)
  }
  $acl.SetSecurityDescriptorSddlForm('D:P(D;;FA;;;NU)(A;;FA;;;' + $sid.Value + ')', 'Access')
  $p.SetAccessControl($acl)
  $actual = $p.GetAccessControl()
  if ($actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'Wrong pipe owner' }
  if ($actual.GetSecurityDescriptorSddlForm('Access') -ne $acl.GetSecurityDescriptorSddlForm('Access')) {
    throw 'Cannot verify coordinator pipe access'
  }
} finally { $p.Dispose() }
`;

export function secureWindowsCoordinatorPipe(path: string): void {
  if (!isWindowsCoordinatorPipe(path)) throw new Error('Invalid Windows coordinator pipe name');
  protectWindowsPipe(path);
}

export function secureWindowsProviderPipe(path: string): void {
  if (!path.startsWith(providerPrefix) || !/^[a-f0-9]{64}$/u.test(path.slice(providerPrefix.length)))
    throw new Error('Invalid Windows provider pipe name');
  protectWindowsPipe(path);
}

function protectWindowsPipe(path: string): void {
  execFileSync(
    systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', protectPipe],
    { env: { ...process.env, CORAL_PIPE_NAME: win32.basename(path) }, windowsHide: true, timeout: 5000, stdio: 'pipe' },
  );
}
