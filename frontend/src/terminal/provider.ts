import type { TerminalService } from './contract'
import { createFetchTerminalService } from './fetchProvider'
import { MockTerminalService } from './mockProvider'
import type { ProviderMode } from '@/providerMode'
import { fallbackT, type T } from './translate'

// The `mock | real` provider seam (DESIGN-0022). One factory selects the provider by config; the store
// and views depend only on the `TerminalService` contract, so swapping is a config change, not a code
// change. The demo defaults to the offline mock; pointing at the governed `/api/terminal` BFF + the
// webssh2 proxy is `mode: 'real'`.

export function createTerminalService(
  mode: ProviderMode,
  token: () => string | null,
  t: T = fallbackT,
): TerminalService {
  return mode === 'real' ? createFetchTerminalService(token, t) : new MockTerminalService(t)
}
