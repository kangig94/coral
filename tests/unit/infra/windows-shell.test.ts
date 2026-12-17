import { describe, expect, it } from 'vitest';

import {
  resolveProviderExecutable,
  shouldUseWindowsCommandShell,
  windowsCommandName,
} from '#src/infra/windows-shell.js';

describe('windows shell command helpers', () => {
  it('leaves commands unchanged and disables shell outside Windows', () => {
    expect(windowsCommandName('codex', 'linux')).toBe('codex');
    expect(shouldUseWindowsCommandShell('codex.cmd', 'linux')).toBe(false);
  });

  it('maps bare commands to native executables on Windows', () => {
    expect(windowsCommandName('codex', 'win32')).toBe('codex.exe');
    expect(windowsCommandName('claude', 'win32')).toBe('claude.exe');
    expect(windowsCommandName(' codex ', 'win32')).toBe('codex.exe');
    expect(windowsCommandName('/opt/bin/codex', 'win32')).toBe('/opt/bin/codex');
  });

  it('refuses Windows command-shell launches', () => {
    expect(() => shouldUseWindowsCommandShell('codex.cmd', 'win32')).toThrow(
      'Windows command-shell launch is unsupported',
    );
    expect(() => shouldUseWindowsCommandShell('C:\\tools\\run.bat', 'win32')).toThrow(
      'Windows command-shell launch is unsupported',
    );
    expect(() => shouldUseWindowsCommandShell('codex.ps1', 'win32')).toThrow();
    expect(shouldUseWindowsCommandShell('node.exe', 'win32')).toBe(false);
    expect(windowsCommandName('codex.exe', 'win32')).toBe('codex.exe');
    expect(windowsCommandName('claude.CMD', 'win32')).toBe('claude.CMD');
  });

  it('uses only absolute PATH entries from the supplied environment and never implicitly searches cwd', () => {
    const visited: string[] = [];
    const executable = 'D:\\사용자 도구\\codex.exe';
    const stat = (path: string) => {
      visited.push(path);
      if (path.startsWith('C:')) throw Object.assign(new Error(), { code: 'ENOENT' });
      return { isFile: () => path === executable };
    };
    const env = { Path: ';.;bin;C:project;C:\\missing;"D:\\사용자 도구";C:\\other' };
    expect(resolveProviderExecutable('codex.exe', env, stat, 'win32')).toBe(executable);
    expect(visited).toEqual(['C:\\missing\\codex.exe', executable]);
    expect(() => resolveProviderExecutable('codex.exe', {}, stat, 'win32')).toThrow(/PATH/);
    expect(() => resolveProviderExecutable('.\\codex.exe', env, stat, 'win32')).toThrow(/absolute/);
    expect(() => resolveProviderExecutable('codex.cmd', env, stat, 'win32')).toThrow(/command-shell/);
    expect(resolveProviderExecutable('codex', {}, stat, 'linux')).toBe('codex');
  });
});
