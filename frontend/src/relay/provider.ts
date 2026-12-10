import type { RelayService } from './contract'
import { createFetchRelayService } from './fetchProvider'
import { MockRelayService } from './mockProvider'
import type { ProviderMode } from '@/providerMode'

// The `mock | real` provider seam (DESIGN-0008 §`mock | real`). One factory selects the provider by
// config; consumers (the store, the views) depend only on the `RelayService` contract, so swapping
// providers is a config change, not a code change. The caller picks the mode: the app passes
// `defaultProviderMode` (providerMode.ts), which is `real`, the governed `/api/relay` BFF over the
// Frappe connector, unless `VITE_PROVIDER_MODE=mock` selects the offline mock.

export function createRelayService(mode: ProviderMode, token: () => string | null): RelayService {
  return mode === 'real' ? createFetchRelayService(token) : new MockRelayService()
}
