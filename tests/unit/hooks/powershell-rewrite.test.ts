import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderJobsOperatorCommand } from '#src/cli/format/jobs.js';

// @ts-expect-error — the plugin registry is plain Node ESM.
import { hasLiveWork } from '../../../clients/hooks/lib/live-work-registry.mjs';

import {
  BASH_REWRITE_HOOK,
  cleanupFixtures,
  createFixture,
  expectBashRewriteOutput,
  liveWorkBackgroundDir,
  runHook,
  type HookFixture,
} from './_helpers.js';

afterEach(cleanupFixtures);
afterEach(() => vi.unstubAllEnvs());
const sessionId = 'ps-session-1';

function rewrite(fixture: HookFixture, command: string, codex = false, background = false, script = BASH_REWRITE_HOOK) {
  return runHook(
    script,
    {
      hook_event_name: 'PreToolUse',
      tool_name: codex ? 'Bash' : 'PowerShell',
      session_id: sessionId,
      cwd: fixture.projectRoot,
      tool_input: { command, timeout: 70000, description: 'list jobs', run_in_background: background },
    },
    {
      CLAUDE_PROJECT_DIR: fixture.projectRoot,
      CORAL_WORK_ROOT_OVERRIDE: fixture.workRoot,
    },
    codex ? ['--codex-requires-allow'] : [],
  );
}

function install(fixture: HookFixture) {
  const plugin = join(fixture.root, "한글 & $test 'active' #1");
  cpSync(join(process.cwd(), 'clients', 'hooks'), join(plugin, 'hooks'), { recursive: true });
  const bridge = join(plugin, 'bridge');
  mkdirSync(bridge);
  writeFileSync(
    join(bridge, 'coral-cli'),
    `
    const assert = require('node:assert/strict');
    assert.equal(process.env.PATH.split(';')[0], __dirname);
    console.log(JSON.stringify({owner: process.env.CORAL_OWNER, args: process.argv.slice(2)}));
  `,
  );
  return join(plugin, 'hooks', 'bash-rewrite.mjs');
}

function invoke(shell: string, command: string, owner?: string) {
  return spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    env: { ...process.env, CORAL_OWNER: owner },
  });
}

it('accepts literal input assignments without authorizing expressions or additional statements', () => {
  const fixture = createFixture();
  const command = "coral-cli jobs send job-1 --input=-n --input='two words' --input=a=b";
  expect(expectBashRewriteOutput(rewrite(fixture, command)).hookSpecificOutput.permissionDecision).toBe('allow');
  for (const suffix of ['$(Get-Date)', '"$HOME"', "'ok'; Get-Date", "'ok'| Out-Null"]) {
    const result = rewrite(fixture, 'coral-cli jobs send job-1 --input=' + suffix);
    if (result.stdout)
      expect(expectBashRewriteOutput(result).hookSpecificOutput).not.toHaveProperty('permissionDecision');
  }
});

describe.runIf(process.platform === 'win32')('PowerShell PreToolUse', () => {
  it.each(['sync', 'async'])(
    'routes the Copilot Bash alias to PowerShell in %s mode',
    (mode) => {
      const fixture = createFixture();
      const script = install(fixture);
      const run = (command: string) =>
        expectBashRewriteOutput(
          runHook(
            script,
            {
              hook_event_name: 'PreToolUse',
              tool_name: 'Bash',
              session_id: sessionId,
              cwd: fixture.projectRoot,
              tool_input: { command, mode, description: 'wait for job' },
            },
            {
              COPILOT_PLUGIN_ROOT: fixture.pluginRoot,
              CLAUDE_PROJECT_DIR: fixture.projectRoot,
              CORAL_WORK_ROOT_OVERRIDE: fixture.workRoot,
            },
          ),
        ).hookSpecificOutput;

      const output = run('coral-cli jobs wait demo');
      expect(output.permissionDecision).toBe('allow');
      expect(output.updatedInput).toMatchObject({ mode, description: 'wait for job' });
      expect(output.updatedInput.command).not.toContain('export PATH');
      const child = invoke('pwsh.exe', output.updatedInput.command);
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ owner: sessionId, args: ['jobs', 'wait', 'demo'] });
      const dir = liveWorkBackgroundDir(fixture, sessionId);
      expect(existsSync(dir)).toBe(mode === 'async');
      if (mode === 'async') expect(readdirSync(dir).some((name) => name.endsWith('.exited.0'))).toBe(true);
      expect(run('coral-cli jobs list; Get-Date')).not.toHaveProperty('permissionDecision');
    },
    10000,
  );

  it('tracks a background Coral wait without changing the host timeout or the job owner', () => {
    const fixture = createFixture();
    const output = expectBashRewriteOutput(
      rewrite(fixture, 'coral-cli jobs wait abc --all', false, true, install(fixture)),
    ).hookSpecificOutput;
    expect(output.permissionDecision).toBe('allow');
    expect(output.updatedInput).toMatchObject({ timeout: 70000, run_in_background: true });
    const child = invoke('pwsh.exe', output.updatedInput.command);
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ owner: sessionId, args: ['jobs', 'wait', 'abc', '--all'] });
    const dir = liveWorkBackgroundDir(fixture, sessionId);
    expect(JSON.parse(readFileSync(join(dir, '..', 'job-guard.json'), 'utf8')).waitedAt).toBeGreaterThan(0);
    expect(readdirSync(dir).some((name) => name.endsWith('.exited.0'))).toBe(true);
  });

  it.each(['pwsh.exe', 'powershell.exe'])(
    'preserves background status and terminal markers in %s',
    (shell) => {
      for (const [cmd, expected] of [
        ['Write-Output ok', 0],
        ['node -e "process.exit(13)"', 13],
        ['throw "failed"', 1],
        ['Write-Output "exit 14"; exit 17', 17],
        ['$n = 3; exit ($n + 16)', 19],
      ] as const) {
        const fixture = createFixture();
        const output = expectBashRewriteOutput(rewrite(fixture, cmd, false, true)).hookSpecificOutput;
        expect(output).not.toHaveProperty('permissionDecision');
        expect(output.updatedInput).toMatchObject({ timeout: 70000, run_in_background: true });
        const child = invoke(shell, output.updatedInput.command);
        expect(child.status, child.stderr).toBe(expected);
        if (expected === 17) expect(child.stdout.trim()).toBe('exit 14');
        const entries = readdirSync(liveWorkBackgroundDir(fixture, sessionId));
        const id = entries.find((name) => name.endsWith('.launched'))?.split('.')[0];
        expect(entries).toContain(`${id}.started`);
        expect(entries).toContain(`${id}.exited.${expected}`);
      }
    },
    20000,
  );

  it('detects the live shell across processes and releases the lock immediately on forced termination', async () => {
    const fixture = createFixture();
    vi.stubEnv('CORAL_WORK_ROOT_OVERRIDE', fixture.workRoot);
    const output = expectBashRewriteOutput(rewrite(fixture, 'Start-Sleep -Seconds 30', false, true)).hookSpecificOutput;
    const dir = liveWorkBackgroundDir(fixture, sessionId);
    const child = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', output.updatedInput.command], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 12000,
    });
    const done = once(child, 'exit');
    try {
      await vi.waitFor(() => expect(readdirSync(dir).some((name) => name.endsWith('.started'))).toBe(true), {
        timeout: 6000,
      });
      expect(hasLiveWork(fixture.projectRoot, sessionId)).toEqual({ live: true, notice: null });
    } finally {
      child.kill();
      await done;
    }
    expect(readdirSync(dir).some((name) => name.includes('.exited.'))).toBe(false);
    expect(hasLiveWork(fixture.projectRoot, sessionId)).toEqual({ live: false, notice: null });
  }, 18000);

  it.each(['pwsh.exe', 'powershell.exe'])(
    'runs only the active CLI with literal arguments in %s',
    (shell) => {
      const fixture = createFixture();
      const script = install(fixture);
      for (const codex of [false, true]) {
        const command = "coral-cli jobs list --mine 'a; $(echo unsafe) & it''s literal'";
        const output = expectBashRewriteOutput(rewrite(fixture, command, codex, false, script)).hookSpecificOutput;
        expect(output.permissionDecision).toBe('allow');
        expect(output.updatedInput).toMatchObject({
          timeout: 70000,
          description: 'list jobs',
          run_in_background: false,
        });
        const owner = codex ? 'inherited' : undefined;
        const child = invoke(shell, output.updatedInput.command, owner);
        expect(child.status, child.stderr).toBe(0);
        expect(JSON.parse(child.stdout)).toEqual({
          owner: owner ?? sessionId,
          args: ['jobs', 'list', '--mine', "a; $(echo unsafe) & it's literal"],
        });
      }
    },
    20000,
  );

  it.each(['pwsh.exe', 'powershell.exe'])(
    'round-trips generated operator commands and legacy native arguments through Codex on %s',
    (shell) => {
      const fixture = createFixture();
      const script = install(fixture);
      for (const inputTokens of [
        ['-n', 'two words', 'a=b'],
        ['a=b', '{"key":"value"}', '', 'C:\\two words\\'],
      ]) {
        const command = renderJobsOperatorCommand({ kind: 'send-job', jobId: 'job-1', inputTokens });
        const output = expectBashRewriteOutput(rewrite(fixture, command, true, false, script)).hookSpecificOutput;
        expect(output.permissionDecision).toBe('allow');
        const result = invoke(shell, output.updatedInput.command);
        expect(result.status, result.stderr).toBe(0);
        const expected =
          inputTokens[0] === '-n' ? inputTokens.map((value) => '--input=' + value) : ['-i', ...inputTokens];
        expect(JSON.parse(result.stdout).args).toEqual(['jobs', 'send', 'job-1', ...expected]);
      }
    },
    15000,
  );

  it.each(['pwsh.exe', 'powershell.exe'])(
    'preserves script prologues before background tracking and mixed commands on %s',
    (shell) => {
      const fixture = createFixture();
      const script = install(fixture);
      const header = "# initial comment\nusing namespace System.Text\nparam($name = 'demo')\n";
      for (const background of [true, false]) {
        const command = header + (background ? '[StringBuilder]::new($name).ToString()' : 'coral-cli jobs wait $name');
        const output = expectBashRewriteOutput(rewrite(fixture, command, false, background, script)).hookSpecificOutput;
        expect(output).not.toHaveProperty('permissionDecision');
        const result = invoke(shell, output.updatedInput.command);
        expect(result.status, result.stderr).toBe(0);
        expect(background ? result.stdout.trim() : JSON.parse(result.stdout).args.at(-1)).toBe('demo');
      }
      const entries = readdirSync(liveWorkBackgroundDir(fixture, sessionId));
      expect(entries.filter((name) => name.endsWith('.launched'))).toHaveLength(1);
      expect(entries.filter((name) => name.endsWith('.exited.0'))).toHaveLength(1);
    },
    15000,
  );

  it('does not authorize shell expressions, extra commands or redirection on Codex', () => {
    const fixture = createFixture();
    for (const suffix of [
      '; Get-Date',
      ' && whoami',
      ' | Out-Null',
      ' > file',
      ' $(Get-Date)',
      ' "$HOME"',
      ' `n',
      ' --% & echo hi',
      '\nGet-Date',
      ' \u2019; Get-Date; \u2019',
    ]) {
      const result = rewrite(fixture, 'coral-cli jobs wait one' + suffix, true, true);
      expect(result.stdout, suffix).toBe('');
    }
    expect(existsSync(liveWorkBackgroundDir(fixture, sessionId))).toBe(false);
  });

  it('uses actual command positions, keeps normal permissions and records only real waits', () => {
    const fixture = createFixture();
    const guard = join(liveWorkBackgroundDir(fixture, sessionId), '..', 'job-guard.json');
    expect(rewrite(fixture, 'Write-Output "coral-cli jobs wait fake"; # coral-cli jobs wait fake').stdout).toBe('');
    expect(existsSync(guard)).toBe(false);
    const script = install(fixture);
    const command =
      "Write-Verbose '🐚'; & coral-cli jobs wait real | ConvertFrom-Json | ForEach-Object { $_.args[-1] }";
    const output = expectBashRewriteOutput(rewrite(fixture, command, false, false, script)).hookSpecificOutput;
    expect(output).not.toHaveProperty('permissionDecision');
    expect(JSON.parse(readFileSync(guard, 'utf8')).waitedAt).toBeGreaterThan(0);
    const child = invoke('pwsh.exe', output.updatedInput.command);
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe('real');
  }, 10000);
});
