import { beforeEach, describe, expect, it, vi } from 'vitest'

const { replace, completeSso, setUser, chain, navigateTo } = vi.hoisted(() => ({
  chain: vi.fn(),
  navigateTo: vi.fn(),
  replace: vi.fn(),
  completeSso: vi.fn(),
  setUser: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ replace }) }))
vi.mock('@/auth/authProvider', () => ({ authProvider: { completeSso } }))
vi.mock('@/connectors/fetchProvider', () => ({
  createConnectorCredentialService: () => ({ chain }),
  navigateTo,
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ setUser }) }))

import { flushPromises, mount } from '@vue/test-utils'
import AuthCallbackView from './AuthCallbackView.vue'
import { useAppLoading } from '@/composables/useAppLoading'

beforeEach(() => {
  replace.mockReset()
  completeSso.mockReset()
  setUser.mockReset()
  chain.mockReset()
  chain.mockResolvedValue({ url: null })
  navigateTo.mockReset()
  sessionStorage.clear()
  useAppLoading().endEntering()
})

describe('AuthCallbackView', () => {
  it('enters the app after a successful redeem', async () => {
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(setUser).toHaveBeenCalledWith({ username: 'a' }, 't')
    expect(replace).toHaveBeenCalledWith('/')
  })

  it('carries the remembered page through the chain and enters it when nothing is left', async () => {
    sessionStorage.setItem('sso.returnTo', '/tickets/5')
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(chain).toHaveBeenCalledWith('/tickets/5')
    expect(replace).toHaveBeenCalledWith('/tickets/5')
    expect(sessionStorage.getItem('sso.returnTo')).toBeNull()
  })

  it('ends the entering layer and goes home on a bfcache restore', async () => {
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    chain.mockResolvedValue({ url: 'https://gitlab/authorize' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(useAppLoading().enteringMessage.value).not.toBeNull()
    replace.mockReset()
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    expect(useAppLoading().enteringMessage.value).toBeNull()
    expect(replace).toHaveBeenCalledWith('/')
  })

  it('redirects to ?sso=failed when the backend is unavailable, not denied', async () => {
    completeSso.mockResolvedValue({ ok: false, code: 'unavailable' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/login?sso=failed')
  })

  it('redirects to ?sso=denied when the redeem is refused', async () => {
    completeSso.mockResolvedValue({ ok: false })
    mount(AuthCallbackView)
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/login?sso=denied')
  })

  it('redirects to ?sso=failed on a transport or parse failure and clears the layer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    completeSso.mockRejectedValue(new SyntaxError('bad json'))
    mount(AuthCallbackView)
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/login?sso=failed')
    expect(useAppLoading().enteringMessage.value).toBeNull()
  })

  it('navigates to the chain url after a successful completeSso and keeps the layer up', async () => {
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    chain.mockResolvedValue({ url: 'https://gitlab/authorize' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(chain).toHaveBeenCalledWith('/')
    expect(navigateTo).toHaveBeenCalledWith('https://gitlab/authorize')
    expect(replace).not.toHaveBeenCalled()
    expect(useAppLoading().enteringMessage.value).not.toBeNull()
  })

  it('enters / when chain fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    chain.mockRejectedValue(new Error('boom'))
    mount(AuthCallbackView)
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/')
    expect(replace).not.toHaveBeenCalledWith('/login?sso=failed')
    expect(navigateTo).not.toHaveBeenCalled()
  })

  it('enters / and clears the layer when chain times out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    chain.mockRejectedValue(new DOMException('timed out', 'TimeoutError'))
    mount(AuthCallbackView)
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/')
    expect(replace).not.toHaveBeenCalledWith('/login?sso=failed')
    expect(useAppLoading().enteringMessage.value).toBeNull()
  })

  it('marks the SSO resume with the return page before leaving for the chain url', async () => {
    sessionStorage.setItem('sso.returnTo', '/tickets/5')
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    chain.mockResolvedValue({ url: 'https://gitlab/authorize' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(sessionStorage.getItem('sso.resume')).toBe('/tickets/5')
  })

  it('sets no resume mark when the chain has nowhere to go', async () => {
    completeSso.mockResolvedValue({ ok: true, user: { username: 'a' }, token: 't' })
    mount(AuthCallbackView)
    await flushPromises()
    expect(sessionStorage.getItem('sso.resume')).toBeNull()
  })
})
