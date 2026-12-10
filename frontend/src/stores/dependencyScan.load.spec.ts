import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { isScanBusy, useDependencyScanStore, type DependencyScanView } from './dependencyScan'

// The status read and the start (design record 2026-11-04, §7; addendum 2026-11-05, E3). A read
// tells its caller whether it landed, so the dialog never judges a view a newer request replaced.
// A start the server refuses because the scan slot is taken (409) is no failure of the scan.

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

const idle = (): DependencyScanView => ({
  configured: true,
  state: 'idle',
  running: null,
  pending: null,
  last: null,
})

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
  auth.token = 'session-admin'
})

describe('useDependencyScanStore, reading the status', () => {
  it('says the read landed', async () => {
    globalThis.fetch = vi.fn(async () => reply(idle())) as unknown as typeof fetch
    const store = useDependencyScanStore()
    await expect(store.load(4)).resolves.toBe(true)
    expect(store.view).toEqual(idle())
  })

  it('says a read a newer one replaced did not land, and leaves the view to the newer one', async () => {
    let answer: (v: unknown) => void = () => undefined
    globalThis.fetch = vi.fn(
      () => new Promise((resolve) => (answer = resolve)),
    ) as unknown as typeof fetch
    const store = useDependencyScanStore()
    const first = store.load(4)
    store.stopReading()
    answer(reply(idle()))
    await expect(first).resolves.toBe(false)
    expect(store.view).toBeNull()
  })

  it('says a failed read landed, with its reason in the error slot', async () => {
    globalThis.fetch = vi.fn(async () => reply({ message: 'boom' }, 500)) as unknown as typeof fetch
    const store = useDependencyScanStore()
    await expect(store.load(4)).resolves.toBe(true)
    expect(store.error).toBe('boom')
  })
})

describe('useDependencyScanStore, starting', () => {
  it('rejects a start the server refuses as busy (409) without a read failure in the error slot', async () => {
    globalThis.fetch = vi.fn(async () =>
      reply({ message: 'another project scan is waiting' }, 409),
    ) as unknown as typeof fetch
    const store = useDependencyScanStore()
    const failure = await store.start(4, { line: 'default' }).catch((e: unknown) => e)
    expect(isScanBusy(failure)).toBe(true)
    expect(store.error).toBeNull()
  })

  it('records any other refusal in the error slot', async () => {
    globalThis.fetch = vi.fn(async () =>
      reply({ message: 'roots: too many' }, 400),
    ) as unknown as typeof fetch
    const store = useDependencyScanStore()
    const failure = await store.start(4, { line: 'default' }).catch((e: unknown) => e)
    expect(isScanBusy(failure)).toBe(false)
    expect(store.error).toBe('roots: too many')
  })
})
