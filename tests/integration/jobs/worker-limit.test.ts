import { describe, expect, it } from 'vitest';

import { buildControllerEnv } from '#src/transport/invocation-context.js';
import { testPrincipal } from '#tests/helpers/principal.js';
import { conversationIdentityFixture } from './conversation-identity-fixture.js';

describe('worker limits on a running coordinator', () => {
  it('uses the latest operator environment and promotes waiting work without restarting', async () => {
    const f = conversationIdentityFixture({ stall: true });
    const principal = testPrincipal({ transport: 'ipc', binding: f.ctx.principal.binding });
    const launch = async (prompt: string, limit?: string, caller = principal) => {
      const coralEnv = limit === undefined ? {} : { CORAL_MAX_WORKERS: limit };
      const ctx = {
        ...f.ctx,
        principal: caller,
        coralEnv: buildControllerEnv({ coralEnv }, { CORAL_MAX_WORKERS: '1' }),
      };
      const result = await f.drive(f.service.start('codex', { prompt }, ctx));
      if (result.status !== 'running' && result.status !== 'queued') throw new Error(result.message);
      return result;
    };
    try {
      const first = await launch('first', '1');
      const second = await launch('second', '1');
      expect(second.status).toBe('queued');
      const third = await launch('third', '32');
      expect(third.status).toBe('running');
      expect(f.admission.getActiveJobIds()).toEqual([first.jobId, second.jobId, third.jobId]);

      const fourth = await launch('lower', '1');
      expect(fourth.status).toBe('queued');
      const child = testPrincipal({ transport: 'ipc', subject: 'agent', binding: principal.binding });
      expect((await launch('child', '20', child)).status).toBe('queued');
      expect(f.admission.getActiveJobIds()).toEqual([first.jobId, second.jobId, third.jobId]);
      for (const job of [first, second, third]) {
        f.finish(job.jobId);
        await f.drive(f.service.waitForJobTerminal(job.jobId, 10_000));
      }
      expect(f.admission.getActiveJobIds()).toEqual([fourth.jobId]);
      expect((await launch('unlimited', '-1')).status).toBe('running');
      expect(f.admission.queueDepth()).toBe(0);
      expect((await launch('lower-again', '1')).status).toBe('queued');
      expect((await launch('unset')).status).toBe('running');
      expect(f.admission.queueDepth()).toBe(0);
    } finally {
      await f.dispose();
    }
  });
});
