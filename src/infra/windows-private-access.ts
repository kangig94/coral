import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';

// Use Windows PowerShell's .NET Framework ACL APIs without loading a profile.
// Never interpolate a filesystem path into the command.
const privateAccess = `
$ErrorActionPreference = 'Stop'
$path = $env:CORAL_ACL_PATH
$directory = $env:CORAL_ACL_DIRECTORY -eq '1'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$type = [Security.Principal.SecurityIdentifier]
$item = if ($directory) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid private path' }
$acl = $item.GetAccessControl()
$owner = $acl.GetOwner($type)
# Elevated tokens may assign Administrators as the owner of new objects.
# Pin directories to the user. A file created under such a directory inherits
# its user-only DACL, but its owner still comes from the creator's token.
$normalize = $owner -ne $sid
if ($normalize -and ($owner -ne $identity.Owner -or
    !$owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid))) {
  throw 'Private path is owned by a different user'
}
function Test-PrivateAccess {
  $inherited = $acl.GetOwner($type) -ne $sid
  if ($inherited) {
    if (!$normalize -or $directory -or $env:CORAL_ACL_SET -eq '1' -or $acl.AreAccessRulesProtected) { return $false }
    $parent = $item.Directory.GetAccessControl()
    if ($parent.GetOwner($type) -ne $sid -or !$parent.AreAccessRulesProtected) { return $false }
  }
  if ($directory -and !$acl.AreAccessRulesProtected) { return $false }
  $allowed = $false
  foreach ($rule in $acl.GetAccessRules($true, $true, $type)) {
    if ($inherited -and !$rule.IsInherited) { return $false }
    if ($rule.IdentityReference -ne $sid -or $rule.AccessControlType -ne 'Allow') { return $false }
    if ($rule.PropagationFlags -ne 'None') { return $false }
    if ($directory -and [int]$rule.InheritanceFlags -ne 3) { return $false }
    if ($rule.FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl) { $allowed = $true }
  }
  return $allowed
}
if ($env:CORAL_ACL_SET -eq '1' -and !(Test-PrivateAccess)) {
  $flags = if ($directory) { 'OICI' } else { '' }
  $descriptor = 'D:P(A;' + $flags + ';FA;;;' + $sid.Value + ')'
  $acl.SetSecurityDescriptorSddlForm($descriptor, 'Access')
  if ($normalize) { $acl.SetOwner($sid) }
  $item.SetAccessControl($acl)
  $acl = $item.GetAccessControl()
}
if (!(Test-PrivateAccess)) { exit 1 }
'private'
`;

function verifyPrivateAccess(path: string, directory: boolean, repair: boolean): void {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/iu.test(root)) throw new Error('Cannot locate Windows System32.');
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink() || (directory ? !before.isDirectory() : !before.isFile() || before.nlink !== 1n))
    throw new Error('Invalid private path.');
  let evidence: string;
  try {
    evidence = execFileSync(
      win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', privateAccess],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CORAL_ACL_PATH: path,
          CORAL_ACL_DIRECTORY: directory ? '1' : '0',
          CORAL_ACL_SET: repair ? '1' : '0',
        },
      },
    );
  } catch {
    throw new Error('Windows private path owner or access check failed.');
  }
  const after = lstatSync(path, { bigint: true });
  if (
    evidence.trim() !== 'private' ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.nlink !== after.nlink
  )
    throw new Error('Cannot verify private path.');
}

export function setWindowsPrivateMode(path: string, mode: number): void {
  if (mode !== 0o700 && mode !== 0o600) throw new Error('Unsupported private mode.');
  verifyPrivateAccess(path, mode === 0o700, true);
}

export function hasWindowsPrivateFileAccess(path: string): boolean {
  try {
    verifyPrivateAccess(path, false, false);
    return true;
  } catch {
    return false;
  }
}
