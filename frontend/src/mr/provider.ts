import type { MrService } from './contract'
import { createFetchMrService } from './fetchProvider'
import { MockMrService } from './mockProvider'
import type { ProviderMode } from '@/providerMode'

// The `mock | real` provider seam (DESIGN-0004 §mock | real). One factory selects the provider by
// config; consumers (the store, the views) depend only on the `MrService` contract, so swapping
// providers is a config change, not a code change. The demo defaults to the offline mock; pointing at
// the governed `/api/mr` BFF (over the federated GitLab connector) is `mode: 'real'`.

export function createMrService(mode: ProviderMode, token: () => string | null): MrService {
  return mode === 'real' ? createFetchMrService(token) : new MockMrService()
}
