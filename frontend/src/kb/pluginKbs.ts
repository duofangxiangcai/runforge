import { apiFetch } from '@/api'

// Fetches the CLI-capable plugin-KB registrations that back the /knowledge dropdown (design 2026-07-15
// §8). Fail-soft: any error → empty list, so the assistant panel simply offers no plugin-KB option.
export interface PluginKbInfo {
  id: string
  label: string
  modes: string[]
}

export async function fetchPluginKbs(token: string | null): Promise<PluginKbInfo[]> {
  try {
    return (await apiFetch<PluginKbInfo[]>('/api/kb/plugin-kbs', { token: () => token })) ?? []
  } catch {
    return []
  }
}
