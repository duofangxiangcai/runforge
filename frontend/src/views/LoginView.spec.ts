// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

const { push, authenticate, loginMethods, routeQuery } = vi.hoisted(() => ({
  push: vi.fn(),
  authenticate: vi.fn(),
  loginMethods: vi.fn(),
  routeQuery: { value: {} as Record<string, unknown> },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push }),
  useRoute: () => ({ query: routeQuery.value }),
}))

vi.mock('@/auth/authProvider', () => ({
  authProvider: {
    authenticate,
    loginMethods,
  },
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import LoginView from './LoginView.vue'
import login from '@/i18n/locales/login'
import { useAppLoading } from '@/composables/useAppLoading'

const stubs = {
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}</div>' },
  // Like the real one: `submit` is a declared emit, so a listener on the component does not see the
  // native submit event.
  ElForm: { emits: ['submit', 'submitError', 'reset'], template: '<form><slot /></form>' },
  ElFormItem: { template: '<div><slot /></div>' },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">',
  },
  // No explicit @click: the parent's listener falls through to the native button, so one click
  // means one onSubmit.
  ElButton: { template: '<button><slot /></button>' },
}

function mountLogin() {
  return mount(LoginView, { global: { stubs, mocks: { $t: (k: string) => k } } })
}

async function submit(w: ReturnType<typeof mountLogin>) {
  const inputs = w.findAll('input')
  await inputs[0].setValue('alice')
  await inputs[1].setValue('demo')
  await w.find('form').trigger('submit')
}

beforeEach(() => {
  setActivePinia(createPinia())
  push.mockReset()
  authenticate.mockReset()
  loginMethods.mockReset()
  loginMethods.mockResolvedValue({ sso: false, local: true })
  routeQuery.value = {}
  useAppLoading().endEntering()
})

describe('LoginView hand-over to the app', () => {
  it('holds the full-screen layer up until the navigation settles', async () => {
    authenticate.mockResolvedValue({
      ok: true,
      user: { username: 'alice', name: 'Alice', role: 'PM' },
    })
    // A navigation that has not resolved yet — this is the lazy-chunk window the layer exists for.
    let settle!: () => void
    push.mockReturnValue(new Promise<void>((resolve) => (settle = resolve)))

    const w = mountLogin()
    await submit(w)
    await flushPromises()

    expect(useAppLoading().enteringMessage.value).toBe('login.entering')

    settle()
    await flushPromises()

    expect(useAppLoading().enteringMessage.value).toBeNull()
  })

  it('navigates to the redirect target only after a successful sign-in', async () => {
    authenticate.mockResolvedValue({
      ok: true,
      user: { username: 'alice', name: 'Alice', role: 'PM' },
    })
    push.mockResolvedValue(undefined)

    await submit(mountLogin())
    await flushPromises()

    expect(push).toHaveBeenCalledWith('/')
  })

  it('shows the error and no loading layer when the credentials are rejected', async () => {
    authenticate.mockResolvedValue({ ok: false })

    const w = mountLogin()
    await submit(w)
    await flushPromises()

    expect(useAppLoading().enteringMessage.value).toBeNull()
    expect(push).not.toHaveBeenCalled()
    expect(w.find('.alert').text()).toBe('login.invalid')
  })

  it('says so when the server rate-limits the sign-in, and when it is unreachable', async () => {
    authenticate.mockResolvedValue({ ok: false, code: 'rate_limited', retryAfterSeconds: 900 })
    const w = mountLogin()
    await submit(w)
    await flushPromises()
    expect(w.find('.alert').text()).toBe('login.rateLimited')

    authenticate.mockResolvedValue({ ok: false, code: 'rate_limited' })
    await submit(w)
    await flushPromises()
    expect(w.find('.alert').text()).toBe('login.rateLimitedNoTime')

    authenticate.mockResolvedValue({ ok: false, code: 'unavailable' })
    await submit(w)
    await flushPromises()
    expect(w.find('.alert').text()).toBe('login.unavailable')
  })

  // The page is served on public hosts in every environment, so anything it names about an account
  // is published to the internet. It listed the seeded usernames and their shared password until
  // 2026-09-22; this pins the removal in both places it could come back — markup and catalogue.
  it('names no account and no password', async () => {
    const html = mountLogin().html()

    for (const leak of ['alice', 'bob', 'admin', 'demo']) {
      expect(html).not.toContain(leak)
    }
    expect(JSON.stringify(login)).not.toMatch(/demo/i)
  })

  it('clears the layer if the navigation rejects, so the user is never stranded', async () => {
    authenticate.mockResolvedValue({
      ok: true,
      user: { username: 'alice', name: 'Alice', role: 'PM' },
    })
    push.mockRejectedValue(new Error('chunk load failed'))

    await submit(mountLogin())
    await flushPromises()

    expect(useAppLoading().enteringMessage.value).toBeNull()
  })
})

describe('LoginView form and SSO states', () => {
  it('hides the password form and the separator when password sign-in is off', async () => {
    loginMethods.mockResolvedValue({ sso: true, local: false })
    const w = mountLogin()
    await flushPromises()

    expect(w.find('#login-password').exists()).toBe(false)
    expect(w.text()).not.toContain('login.or')
    expect(w.text()).toContain('login.signInWithMicrosoft')
  })

  it('shows the denied message even when the SSO probe rejects, without an unhandled rejection', async () => {
    loginMethods.mockRejectedValue(new Error('network'))
    routeQuery.value = { sso: 'denied' }

    const w = mountLogin()
    await flushPromises()

    expect(w.find('.alert').text()).toBe('login.ssoDenied')
    expect(w.text()).not.toContain('login.signInWithMicrosoft')
  })

  it('shows the failed message for ?sso=failed', async () => {
    routeQuery.value = { sso: 'failed' }

    const w = mountLogin()
    await flushPromises()

    expect(w.find('.alert').text()).toBe('login.ssoFailed')
  })

  it('shows the SSO button with the separator when SSO is enabled', async () => {
    loginMethods.mockResolvedValue({ sso: true, local: true })

    const w = mountLogin()
    await flushPromises()

    expect(w.find('.login__or').text()).toBe('login.or')
    expect(w.text()).toContain('login.signInWithMicrosoft')
  })

  it('remembers the validated ?redirect for the SSO round trip', async () => {
    loginMethods.mockResolvedValue({ sso: true, local: true })
    routeQuery.value = { redirect: '/tickets/5' }
    sessionStorage.clear()

    const w = mountLogin()
    await flushPromises()
    // jsdom does not navigate; the assignment to location.href is not under test.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await w.find('.login__sso').trigger('click')

    expect(sessionStorage.getItem('sso.returnTo')).toBe('/tickets/5')
  })

  it('submits once when Enter submits the form', async () => {
    authenticate.mockResolvedValue({ ok: false })

    const w = mountLogin()
    const inputs = w.findAll('input')
    await inputs[0].setValue('alice')
    await inputs[1].setValue('demo')
    await w.find('form').trigger('submit')
    await flushPromises()

    expect(authenticate).toHaveBeenCalledTimes(1)
  })

  it('shows required errors under the fields and does not call the backend', async () => {
    const w = mountLogin()
    await w.find('form').trigger('submit')
    await flushPromises()

    const errors = w.findAll('.login__field-error').map((e) => e.text())
    expect(errors).toEqual(['login.usernameRequired', 'login.passwordRequired'])
    expect(w.find('.alert').exists()).toBe(false)
    expect(authenticate).not.toHaveBeenCalled()
  })
})

describe('LoginView: where ?redirect= may send the user', () => {
  beforeEach(() => {
    authenticate.mockResolvedValue({
      ok: true,
      user: { username: 'alice', name: 'Alice', role: 'PM' },
    })
    push.mockResolvedValue(undefined)
  })

  it('follows a site-relative path', async () => {
    routeQuery.value = { redirect: '/activity?runId=12' }
    await submit(mountLogin())
    await flushPromises()

    expect(push).toHaveBeenCalledWith('/activity?runId=12')
  })

  // `?redirect=` is attacker-controllable: a crafted login link must not be able to steer the user
  // anywhere but a path of this app, using the sign-in they just completed as the pretext.
  it.each([
    ['a protocol-relative authority', '//evil.example'],
    ['a backslash authority the browser normalises', '/\\evil.example'],
    ['a tab the browser strips before an authority', '/\t/evil.example'],
    ['an absolute external URL', 'https://evil.example/phish'],
    ['a scheme with no authority', 'javascript:alert(1)'],
    ['a bare host with no leading slash', 'evil.example'],
    ['a repeated query parameter, which arrives as an array', ['/a', '/b']],
    // Fix round 1, M-7.
    ['an encoded authority with no leading slash', '%2F%2Fevil.example'],
    ['a backslash before the slash', '\\/evil.example'],
    ['leading whitespace', ' /evil.example'],
    ['a leading tab', '\t//evil.example'],
    ['a leading control character', '\u0000//evil.example'],
  ])('refuses %s and lands on the app root', async (_case, redirect) => {
    routeQuery.value = { redirect }
    await submit(mountLogin())
    await flushPromises()

    expect(push).toHaveBeenCalledWith('/')
  })

  // An encoded slash or backslash is a same-origin path as long as nothing decodes it; the router
  // keeps it encoded. Pinned verbatim, so that a later change which decodes AFTER the check (and so
  // turns `/%2F%2Fevil.example` into `///evil.example`) goes red.
  it.each(['/%2F%2Fevil.example', '/%5Cevil.example'])(
    'follows the encoded path %s verbatim, never decoded',
    async (redirect) => {
      routeQuery.value = { redirect }
      await submit(mountLogin())
      await flushPromises()

      expect(push).toHaveBeenCalledWith(redirect)
    },
  )
})

describe('LoginView: SSO resume after a connector trip', () => {
  let loc: { href: string }
  beforeEach(() => {
    sessionStorage.clear()
    loc = { href: '' }
    vi.stubGlobal('location', loc)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('restarts the SSO sign-in, remembers the page and clears the mark', async () => {
    sessionStorage.setItem('sso.resume', '/settings')

    mountLogin()
    await flushPromises()

    expect(loc.href).toBe('/api/auth/oidc/start')
    expect(sessionStorage.getItem('sso.returnTo')).toBe('/settings')
    expect(sessionStorage.getItem('sso.resume')).toBeNull()
    expect(useAppLoading().enteringMessage.value).toBe('login.ssoCompleting')
  })

  it('clears the mark and stays on the page with its error after a failed sign-in', async () => {
    sessionStorage.setItem('sso.resume', '/settings')
    routeQuery.value = { sso: 'failed' }

    const w = mountLogin()
    await flushPromises()

    expect(loc.href).toBe('')
    expect(sessionStorage.getItem('sso.resume')).toBeNull()
    expect(w.find('.alert').text()).toBe('login.ssoFailed')
  })

  it('starts nothing without a mark', async () => {
    loginMethods.mockResolvedValue({ sso: true, local: true })

    mountLogin()
    await flushPromises()

    expect(loc.href).toBe('')
    expect(useAppLoading().enteringMessage.value).toBeNull()
  })
})
