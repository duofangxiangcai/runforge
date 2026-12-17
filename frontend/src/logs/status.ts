import { ref, watch, type Ref } from 'vue'
import { apiFetch } from '@/api/apiFetch'
import { useAuthStore } from '@/stores/auth'

interface LogStatus {
  enabled: boolean
}

// Whether the backend log system is on. Any failure reads as off.
export async function fetchLogStatus(): Promise<LogStatus> {
  try {
    const s = await apiFetch<{ enabled?: unknown }>('/api/logs/status')
    return { enabled: s?.enabled === true }
  } catch {
    return { enabled: false }
  }
}

// Fetched once per session and shared; null until the first answer.
const status = ref<LogStatus | null>(null)
let started = false

export async function refreshLogStatus(): Promise<LogStatus> {
  const s = await fetchLogStatus()
  status.value = s
  return s
}

export function useLogStatus(): Ref<LogStatus | null> {
  // The route needs a signed-in user: never fetch while signed out. `syncLogStatusWithSession`
  // refreshes the value on every sign-in and sign-out.
  if (!started && useAuthStore().token) {
    started = true
    void refreshLogStatus()
  }
  return status
}

// Keeps the shared status in step with the session: a sign-in (login, SSO, restored session) fetches
// it once and reports it to `onChange`; a sign-out clears it and reports `{ enabled: false }`.
// Nothing is fetched while signed out. Returns the stop function.
export function syncLogStatusWithSession(onChange: (s: LogStatus) => void): () => void {
  return watch(
    () => useAuthStore().token,
    async (token) => {
      if (!token) {
        started = false
        status.value = null
        onChange({ enabled: false })
        return
      }
      started = true
      const s = await refreshLogStatus()
      if (useAuthStore().token !== token) return // signed out or switched meanwhile
      onChange(s)
    },
    { immediate: true },
  )
}
