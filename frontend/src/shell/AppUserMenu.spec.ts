import { beforeEach, describe, expect, it, vi } from 'vitest'

const { setLocale, errorToast, push } = vi.hoisted(() => ({
  setLocale: vi.fn(() => Promise.resolve()),
  errorToast: vi.fn(),
  push: vi.fn(() => Promise.resolve()),
}))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessage: { error: errorToast } }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ locale: 'en', setLocale }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import AppUserMenu from './AppUserMenu.vue'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'
import { useThemeStore } from '@/stores/theme'

const stubs = {
  ElPopover: {
    props: ['visible'],
    emits: ['update:visible'],
    template:
      '<div class="popover" :data-visible="visible"><slot name="reference" /><slot /></div>',
  },
  // One button per option, so a test can pick a value the way a click on the real group does.
  ElRadioGroup: {
    props: ['options', 'modelValue'],
    emits: ['update:modelValue'],
    template: `<div class="radio" :data-value="modelValue" @click="$emit('update:modelValue', $event.target.getAttribute('data-value'))">
      <slot /></div>`,
  },
  ElRadioButton: {
    props: ['value'],
    template: '<button class="radio__option" :data-value="value"><slot /></button>',
  },
  ElButton: { template: '<button type="button"><slot /></button>' },
  ElAvatar: {
    props: ['fallbackText'],
    template: '<span class="avatar">{{ fallbackText }}</span>',
  },
  ElTag: { template: '<span class="tag"><slot /></span>' },
  AppIcon: { props: ['name', 'prefix'], template: '<i />' },
}

function mountMenu(role = 'Admin') {
  const auth = useAuthStore()
  auth.currentUser = { username: 'alice', name: 'Alice Example', role, side: 'DE' } as never
  auth.token = 'session'
  // Interpolating, so a label built from the person's name can be checked for it.
  const $t = (k: string, p?: Record<string, string>) =>
    p ? `${k} ${Object.values(p).join(' ')}` : k
  return mount(AppUserMenu, { global: { stubs, mocks: { $t } } })
}

type Wrapper = ReturnType<typeof mountMenu>
const group = (w: Wrapper, label: string) => w.get(`.radio[aria-label="${label}"]`)
const option = (w: Wrapper, label: string, value: string) =>
  group(w, label).get(`.radio__option[data-value="${value}"]`)

describe('AppUserMenu', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    setLocale.mockClear()
    errorToast.mockClear()
    push.mockClear()
  })

  it('names the signed-in person with initials, account and role', () => {
    const w = mountMenu()
    expect(w.get('.avatar').text()).toBe('AE')
    expect(w.text()).toContain('Alice Example')
    expect(w.text()).toContain('shell.user.signedIn')
    expect(w.get('.tag').text()).toBe('users.roleAdmin')
  })

  // Speech control users say what they see: the visible name has to be part of the button's name.
  it('names its button after the person', () => {
    const w = mountMenu()
    expect(w.get('.user-menu__trigger').attributes('aria-label')).toBe(
      'shell.user.menu Alice Example',
    )
  })

  // Element Plus writes aria-haspopup and aria-expanded onto the trigger from the popover's role
  // and removes any it did not write, so the role is what has to be right.
  it('opens as a dialog and leaves the trigger state to the popover', () => {
    const w = mountMenu()
    expect(w.get('.popover').attributes('role')).toBe('dialog')
    expect(w.get('.user-menu__trigger').attributes('aria-expanded')).toBeUndefined()
  })

  it('shows a non-admin role as the backend spells it', () => {
    const w = mountMenu('Developer')
    expect(w.get('.tag').text()).toBe('Developer')
  })

  it('switches the language', async () => {
    const w = mountMenu()
    expect(group(w, 'shell.language').attributes('data-value')).toBe('en')
    await option(w, 'shell.language', 'de').trigger('click')
    expect(setLocale).toHaveBeenCalledWith('de')
  })

  it('tells the person when the language could not be switched', async () => {
    setLocale.mockRejectedValueOnce(new Error('locale bundle unavailable'))
    const w = mountMenu()
    await option(w, 'shell.language', 'zh').trigger('click')
    await flushPromises()
    expect(errorToast).toHaveBeenCalledWith('locale bundle unavailable')
  })

  it('shows the zone in use and switches it', async () => {
    const w = mountMenu()
    // English defaults to German time until a zone is picked.
    expect(group(w, 'shell.timezoneLabel').attributes('data-value')).toBe('Europe/Berlin')
    await option(w, 'shell.timezoneLabel', 'Asia/Shanghai').trigger('click')
    expect(useSettingsStore().explicitTimezone).toBe('Asia/Shanghai')
  })

  it('switches the appearance, system included', async () => {
    const w = mountMenu()
    expect(group(w, 'shell.theme.label').attributes('data-value')).toBe('light')
    await option(w, 'shell.theme.label', 'dark').trigger('click')
    expect(useThemeStore().preference).toBe('dark')
    expect(group(w, 'shell.theme.label').attributes('data-value')).toBe('dark')
    await option(w, 'shell.theme.label', 'system').trigger('click')
    expect(useThemeStore().preference).toBe('system')
  })

  it('opens the personal settings and closes itself', async () => {
    const w = mountMenu()
    await w.findComponent(stubs.ElPopover).vm.$emit('update:visible', true)
    expect(w.get('.popover').attributes('data-visible')).toBe('true')
    const settings = w.findAll('button').find((b) => b.text() === 'nav.settings')!
    await settings.trigger('click')
    expect(push).toHaveBeenCalledWith('/settings')
    expect(w.get('.popover').attributes('data-visible')).toBe('false')
  })

  it('signs out', async () => {
    const w = mountMenu()
    const logout = vi.spyOn(useAuthStore(), 'logout').mockResolvedValue()
    const button = w.findAll('button').find((b) => b.text() === 'shell.logout')!
    await button.trigger('click')
    expect(logout).toHaveBeenCalled()
  })
})
