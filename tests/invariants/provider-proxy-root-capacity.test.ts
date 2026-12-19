import { describe, expect, it } from 'vitest';

import {
  MAX_PROXY_LIVE_PROVIDER_ROOTS,
  providerRootAdmissionRefusal,
} from '#src/provider-proxy/provider-root-authority.js';
import { createProviderOperationReconcilerHarness } from '#tests/helpers/provider-operation-reconciler-harness.js';

describe('provider-proxy-root-capacity', () => {
  it('authorizes local execution when an admitted worker would exceed the proxy root budget', async () => {
    const live = MAX_PROXY_LIVE_PROVIDER_ROOTS;
    const code = providerRootAdmissionRefusal({ live, spawning: 0, spent: live });
    if (code !== 'provider_root_live_capacity') throw new Error('Expected a full proxy');
    const harness = createProviderOperationReconcilerHarness({
      prepareOperation: async () => ({ state: 'capacity', retryable: true, code, reason: 'Full proxy' }),
    });
    try {
      await expect(harness.begin()).resolves.toMatchObject({ kind: 'local-authorized' });
      expect(harness.fatalErrors).toEqual([]);
    } finally {
      harness.reconciler.stop();
      harness.db.close();
    }
  });
});
