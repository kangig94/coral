import { describe, expect, it } from 'vitest';

import { resolveProviderLaunch, shouldUseWindowsCommandShell, windowsCommandName } from '#src/infra/windows-shell.js';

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
    expect(resolveProviderLaunch('codex.exe', [], env, stat, 'win32').command).toBe(executable);
    expect(visited).toEqual(['C:\\missing\\codex.exe', 'C:\\missing\\codex.cmd', executable]);
    expect(() => resolveProviderLaunch('codex.exe', [], {}, stat, 'win32')).toThrow(/PATH/);
    expect(() => resolveProviderLaunch('.\\codex.exe', [], env, stat, 'win32')).toThrow(/absolute/);
    expect(() => resolveProviderLaunch('\\codex.exe', [], env, stat, 'win32')).toThrow(/absolute/);
    expect(() => resolveProviderLaunch('codex.cmd', [], env, stat, 'win32')).toThrow(/command-shell/);
    expect(resolveProviderLaunch('codex', [], {}, stat, 'linux')).toEqual({ command: 'codex', args: [] });
  });

  it.each(['', '\\node_modules\\.bin'])('launches the npm Codex entry point at its PATH position (%s)', (suffix) => {
    const prefix = 'C:\\한글 & tools';
    const directory = prefix + suffix;
    const script = prefix + '\\node_modules\\@openai\\codex\\bin\\codex.js';
    const shim = directory + '\\codex.cmd';
    const fallback = 'D:\\native\\codex.exe';
    const files = new Set([shim, script, fallback]);
    const env = { Path: directory + ';D:\\native' };
    const args = ['app-server', '--help', '%PATH% & "two words"'];
    const resolve = () =>
      resolveProviderLaunch('codex.exe', args, env, (path) => ({ isFile: () => files.has(path) }), 'win32');
    expect(resolve()).toEqual({ command: process.execPath, args: [script, ...args] });
    files.delete(shim);
    expect(resolve()).toEqual({ command: fallback, args });
    files.add(shim);
    files.delete(script);
    expect(resolve()).toEqual({ command: fallback, args });
    files.add(script);
    files.add(directory + '\\codex.exe');
    expect(resolve()).toEqual({ command: directory + '\\codex.exe', args });
  });
});
