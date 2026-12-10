import type { KnowledgeBase } from './contract'
import { createFetchKnowledgeBase } from './fetchProvider'
import { MockKnowledgeBase } from './mockProvider'
import type { ProviderMode } from '@/providerMode'

export type { ProviderMode } from '@/providerMode'

// The `mock | real` provider seam (DESIGN-0003 §Generality — provider axis). One factory selects the
// provider by config; consumers (reader, assistant, store) depend only on the `KnowledgeBase`
// contract, so swapping providers is a config change, not a code change. The mode comes from
// `resolveProviderMode` (`@/providerMode`), which defaults to the real BFF; the offline mock provider
// is `VITE_PROVIDER_MODE=mock`.
//
// A `switch` with no default: a mode added to `ProviderMode` but not handled here is a compile error
// ("lacks ending return statement"), never a silent fall-through to the mock.
export function createKnowledgeBase(mode: ProviderMode, token: () => string | null): KnowledgeBase {
  switch (mode) {
    case 'real':
      return createFetchKnowledgeBase(token)
    case 'mock':
      return new MockKnowledgeBase()
  }
}
