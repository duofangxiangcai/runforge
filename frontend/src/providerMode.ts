// frontend/src/providerMode.ts
// The app-wide default provider mode. We talk to the real backend by default; set
// VITE_PROVIDER_MODE=mock to run the whole app on offline demo providers.
export type ProviderMode = 'mock' | 'real'

export function resolveProviderMode(raw: string | undefined): ProviderMode {
  if (raw === 'mock') return 'mock'
  // A typo ('Mock', ' mock') would otherwise switch to the live backend without a word.
  if (raw !== undefined && raw !== '' && raw !== 'real') {
    console.warn(`Unknown VITE_PROVIDER_MODE "${raw}", using the real backend`)
  }
  return 'real'
}

export const defaultProviderMode: ProviderMode = resolveProviderMode(
  import.meta.env.VITE_PROVIDER_MODE,
)
