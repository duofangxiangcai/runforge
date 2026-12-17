import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { mockApiFetch } from '@/api/testing'
import { useAuthStore } from '@/stores/auth'
import { fetchLogStatus, refreshLogStatus, syncLogStatusWithSession, useLogStatus } from './status'

let api: ReturnType<typeof mockApiFetch>
beforeEach(() => {
  setActivePinia(createPinia())
  api = mockApiFetch()
})
afterEach(() => api.restore())

describe('log status', () => {
  it('reads enabled from the route', async () => {
    api.reply(200, { enabled: true })
    await expect(fetchLogStatus()).resolves.toEqual({ enabled: true })
    expect(api.calls[0].url).toBe('/api/logs/status')
  })

  it.each([404, 500])('resolves disabled on a %s', async (code) => {
    api.reply(code, {})
    await expect(fetchLogStatus()).resolves.toEqual({ enabled: false })
  })

  it('shares one fetch and can be refreshed', async () => {
    useAuthStore().token = 'tok'
    api.reply(200, { enabled: true })
    const a = useLogStatus()
    const b = useLogStatus()
    await new Promise((r) => setTimeout(r, 0))
    expect(a).toBe(b)
    expect(a.value).toEqual({ enabled: true })
    expect(api.calls).toHaveLength(1)
    api.reply(200, { enabled: false })
    await refreshLogStatus()
    expect(a.value).toEqual({ enabled: false })
  })
})

describe('syncLogStatusWithSession', () => {
  const settle = async () => {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }

  it('fetches nothing while signed out, once per sign-in, and clears on sign-out', async () => {
    const auth = useAuthStore()
    const seen = vi.fn()
    const stop = syncLogStatusWithSession(seen)
    await settle()
    expect(api.calls).toHaveLength(0)
    expect(useLogStatus().value).toBeNull()
    expect(api.calls).toHaveLength(0)

    api.reply(200, { enabled: true })
    auth.token = 'tok'
    await settle()
    expect(api.calls).toHaveLength(1)
    expect(seen).toHaveBeenLastCalledWith({ enabled: true })
    expect(useLogStatus().value).toEqual({ enabled: true })

    auth.token = null
    await settle()
    expect(seen).toHaveBeenLastCalledWith({ enabled: false })
    expect(useLogStatus().value).toBeNull()
    expect(api.calls).toHaveLength(1)
    stop()
  })
})
