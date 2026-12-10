import type { ActivityService } from './contract'
import { createFetchActivityService } from './fetchProvider'
import { MockActivityService } from './mockProvider'
import type { ProviderMode } from '@/providerMode'

// The `mock | real` provider seam (DESIGN-0021). One factory selects the provider by config; consumers
// (the store, the view) depend only on the `ActivityService` contract, so swapping the in-session mock
// for the governed `/api/activity` BFF is a config change (`mode: 'real'`), not a code change.

export function createActivityService(
  mode: ProviderMode,
  token: () => string | null,
): ActivityService {
  return mode === 'real' ? createFetchActivityService(token) : new MockActivityService()
}
