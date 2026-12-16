import type * as ChildProcessModule from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { claudeAppServerLifecycle } from '#src/providers/claude/provider-facets.js';
import { compileClaudeBrokerHost } from '#src/providers/claude/execution-plan.js';
import { createClaudeBrokerServer } from '#src/providers/claude/appserver/server.js';
import { mapSessionEnsureParams } from '#src/providers/claude/request-mapping.js';
import { hostFingerprintFromSpec } from '#src/providers/host-identity.js';
import type { ProviderRequest } from '#src/providers/contract.js';
import { TEST_CLAUDE_ACCESS } from '#tests/helpers/provider-credentials.js';
import { fixtureCanonicalWorkDir } from '#tests/helpers/canonical-work-dir.js';
import { EXECUTION_JOB_ID as jobId } from '#tests/helpers/job-executions.js';

const { spawnPrint, spawnPty } = vi.hoisted(() => ({ spawnPrint: vi.fn(), spawnPty: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawnPrint,
}));
vi.mock('@lydell/node-pty', () => ({ spawn: spawnPty }));

const cwd = fixtureCanonicalWorkDir('/workspace');
const hostInput = {
  access: TEST_CLAUDE_ACCESS,
  baseEnv: {},
  platform: 'linux',
  hostRoot: '/plugin/bridge',
  storage: { existsSync: () => true },
};

function request(action: 'exec' | 'resume', coralEnv: Record<string, string>): ProviderRequest {
  return {
    jobId,
    action,
    cwd,
    coralEnv,
    prompt: 'next',
    conversationRef: 'native-conversation',
    bypassPermissions: false,
  };
}

function planExecution(action: 'exec' | 'resume', coralEnv: Record<string, string>) {
  return claudeAppServerLifecycle.planHost({ ...hostInput, purpose: 'execution', request: request(action, coralEnv) });
}

function fingerprint(action: 'exec' | 'resume', coralEnv: Record<string, string>): string {
  return hostFingerprintFromSpec(claudeAppServerLifecycle.compileStableHost(planExecution(action, coralEnv)));
}

async function openResumedSession(coralEnv: Record<string, string>): Promise<void> {
  const input = new PassThrough();
  const output = new PassThrough();
  const replied = new Promise((resolve) => output.once('data', resolve));
  createClaudeBrokerServer({
    env: compileClaudeBrokerHost(planExecution('resume', coralEnv)).environment,
    input,
    output,
    errorOutput: new PassThrough(),
  }).start();
  const params = mapSessionEnsureParams(
    request('resume', coralEnv),
    { sha256: (value) => `hash:${value}` },
    { controllerEnv: {}, projectsRoot: TEST_CLAUDE_ACCESS.projectsRoot },
  );
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/ensure', params })}\n`);
  await replied;
  input.destroy();
}

afterEach(() => vi.clearAllMocks());

describe('Claude continuation transport', () => {
  const stopAtSpawn = () => {
    throw new Error('stopped at spawn');
  };

  it.each<Record<string, string>>([{}, { CORAL_CLAUDE_TRANSPORT: 'print' }])(
    'resumes through claude -p, on the host a first launch uses, under %o',
    async (coralEnv) => {
      spawnPrint.mockImplementation(stopAtSpawn);
      await openResumedSession(coralEnv);
      expect(spawnPty).not.toHaveBeenCalled();
      expect(spawnPrint).toHaveBeenCalledOnce();
      const [command, args] = spawnPrint.mock.calls[0] as [string, string[]];
      expect(command).toBe('claude');
      expect(args[0]).toBe('-p');
      expect(args.slice(args.indexOf('--resume'))).toEqual(['--resume', 'native-conversation']);
      expect(args).not.toContain('--session-id');
      expect(fingerprint('resume', coralEnv)).toBe(fingerprint('exec', coralEnv));
    },
  );

  it('resumes through the PTY, on a host no print execution can share, when the caller selects tui', async () => {
    const coralEnv = { CORAL_CLAUDE_TRANSPORT: 'tui' };
    spawnPty.mockImplementation(stopAtSpawn);
    await openResumedSession(coralEnv);
    expect(spawnPrint).not.toHaveBeenCalled();
    expect(spawnPty).toHaveBeenCalledOnce();
    expect(spawnPty.mock.calls[0]?.slice(0, 2)).toEqual(['claude', ['--resume', 'native-conversation']]);
    expect(fingerprint('resume', coralEnv)).not.toBe(fingerprint('resume', {}));
  });

  it('keeps curation on print', () => {
    const host = claudeAppServerLifecycle.planHost({
      ...hostInput,
      purpose: 'curation',
      request: { cwd, prompt: 'curate' },
    });
    expect(compileClaudeBrokerHost(host).transportMode).toBe('print');
  });
});
