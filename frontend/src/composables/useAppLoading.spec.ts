import { beforeEach, describe, expect, it } from 'vitest'
import { useAppLoading } from './useAppLoading'

// State is module-level by design, so reset it between cases rather than re-importing the module.
beforeEach(() => {
  const loading = useAppLoading()
  loading.endEntering()
  loading.endNavigating()
})

describe('useAppLoading', () => {
  it('starts with both layers off', () => {
    const loading = useAppLoading()
    expect(loading.enteringMessage.value).toBeNull()
    expect(loading.navigating.value).toBe(false)
  })

  it('beginEntering records the message key and endEntering clears it', () => {
    const loading = useAppLoading()
    loading.beginEntering('login.entering')
    expect(loading.enteringMessage.value).toBe('login.entering')
    loading.endEntering()
    expect(loading.enteringMessage.value).toBeNull()
  })

  it('endEntering is idempotent, so `finally` blocks and the router backstop can both call it', () => {
    const loading = useAppLoading()
    loading.beginEntering('login.entering')
    loading.endEntering()
    loading.endEntering()
    expect(loading.enteringMessage.value).toBeNull()
  })

  it('shares one state across call sites (router guard and component see the same layer)', () => {
    useAppLoading().beginNavigating()
    expect(useAppLoading().navigating.value).toBe(true)
    useAppLoading().endNavigating()
    expect(useAppLoading().navigating.value).toBe(false)
  })

  it('the two layers are independent', () => {
    const loading = useAppLoading()
    loading.beginEntering('login.ssoCompleting')
    loading.beginNavigating()
    loading.endNavigating()
    expect(loading.enteringMessage.value).toBe('login.ssoCompleting')
  })

  // vue-router still runs afterEach for a navigation a newer one cancelled, once its lazy chunk
  // lands -- which can be while the newer one is still waiting on its own chunk.
  it('a superseded navigation ending does not hide the bar of the one that replaced it', () => {
    const loading = useAppLoading()
    const first = {}
    const second = {}
    loading.beginNavigating(first)
    loading.beginNavigating(second)
    loading.endNavigating(first)
    expect(loading.navigating.value).toBe(true)
    loading.endNavigating(second)
    expect(loading.navigating.value).toBe(false)
  })
})
