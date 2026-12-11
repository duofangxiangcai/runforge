// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
import { vi, beforeEach, describe, it, expect } from 'vitest'

// Filled in by the vue-router mock below with a reactive route, so a test can navigate.
const routeHolder = vi.hoisted(() => ({ route: { path: '/mr', fullPath: '/mr' } }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ locale: 'en', setLocale: vi.fn() }),
  ElMessage: { error: vi.fn() },
}))

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue')
  routeHolder.route = reactive({ path: '/mr', fullPath: '/mr' })
  return {
    useRouter: () => ({ push: vi.fn() }),
    useRoute: () => routeHolder.route,
    RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
    RouterView: { template: '<div />' },
  }
})

import { mount } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import App from './App.vue'
import AppMenu from '@/shell/AppMenu.vue'
import type { MenuCategory, MenuLocation } from '@/shell/menu'
import { useAuthStore } from '@/stores/auth'
import { DARK_CLASS, useThemeStore } from '@/stores/theme'

const stubs = {
  AppMenu: { props: ['categories', 'current', 'path'], template: '<div class="menu-stub" />' },
  AppUserMenu: true,
  Wordmark: true,
  // The bell owns its own network (fetch + EventSource) from onMounted, and jsdom has neither; its
  // own spec covers it.
  NotificationBell: true,
  ElButton: {
    props: ['icon'],
    template: '<button type="button" :data-icon="icon"><slot /></button>',
  },
  AppIcon: true,
}

function navigate(path: string) {
  routeHolder.route.path = path.split('?')[0]
  routeHolder.route.fullPath = path
}

function mountApp({ role = 'Admin', path = '/mr', signedIn = true } = {}) {
  navigate(path)
  if (signedIn) {
    useAuthStore().currentUser = { username: 'u', name: 'Test User', role } as never
    useAuthStore().token = 'session-u'
  }
  return mount(App, { global: { stubs, mocks: { $t: (k: string) => k } } })
}

const menuProps = (w: ReturnType<typeof mountApp>) =>
  w.findComponent(AppMenu).props() as {
    categories: MenuCategory[]
    current: MenuLocation | null
    path: string
  }
const menuTargets = (w: ReturnType<typeof mountApp>) =>
  menuProps(w).categories.flatMap((c) => c.items.map((i) => i.to))

describe('App shell', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.classList.remove(DARK_CLASS)
    setActivePinia(createPinia())
  })

  it('shows no bar before sign-in', () => {
    const w = mountApp({ signedIn: false })
    expect(w.find('.app-bar').exists()).toBe(false)
  })

  it('links the brand to the ticket desk', () => {
    const w = mountApp()
    const brand = w.get('.app-bar__brand')
    expect(brand.attributes('href')).toBe('/pipeline/tickets')
    expect(brand.attributes('aria-label')).toBe('shell.tickets')
  })

  it('hands the menu the admin-only pages for an admin', () => {
    const w = mountApp({ role: 'Admin' })
    expect(menuTargets(w)).toEqual(expect.arrayContaining(['/projects']))
  })

  it('leaves them out for everyone else', () => {
    const w = mountApp({ role: 'Developer' })
    expect(menuTargets(w)).not.toContain('/projects')
    expect(menuTargets(w)).toContain('/manual-tasks')
  })

  it('tells the menu, and the bar, where the current page sits', () => {
    const w = mountApp({ path: '/mr' })
    expect(menuProps(w).current?.item.to).toBe('/mr')
    const where = w.get('.app-bar__where').text()
    expect(where).toContain('shell.menu.categories.delivery.label')
    expect(where).toContain('nav.mr')
  })

  it('hands the menu the full address, query included', async () => {
    const w = mountApp({ path: '/mr' })
    navigate('/mr?state=merged')
    await w.vm.$nextTick()
    expect(menuProps(w).path).toBe('/mr?state=merged')
  })

  // The page scrolls inside .app-body, not the document, so nothing else brings a new page to its top.
  it('starts every page at the top', async () => {
    const w = mountApp({ path: '/mr' })
    const set = vi.fn()
    Object.defineProperty(w.get('.app-body').element, 'scrollTop', { set, configurable: true })
    navigate('/users')
    await w.vm.$nextTick()
    expect(set).toHaveBeenCalledWith(0)
  })

  it('shows no location for a page the menu does not list', () => {
    const w = mountApp({ path: '/notifications' })
    expect(menuProps(w).current).toBeNull()
    expect(w.find('.app-bar__where').exists()).toBe(false)
  })

  it('switches between light and dark from the bar', async () => {
    const w = mountApp()
    const toggle = () => w.get('.app-bar__theme')
    expect(toggle().attributes('aria-label')).toBe('shell.theme.toDark')
    expect(toggle().attributes('data-icon')).toBe('moon')

    await toggle().trigger('click')
    expect(useThemeStore().preference).toBe('dark')
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(true)
    expect(toggle().attributes('aria-label')).toBe('shell.theme.toLight')
    expect(toggle().attributes('data-icon')).toBe('sun')
  })

  // The theme has to be on before anyone signs in: the login page is dark for a dark-mode user too.
  it('applies the theme without a signed-in user', () => {
    localStorage.setItem('workbench.theme', 'dark')
    mountApp({ signedIn: false })
    expect(document.documentElement.classList.contains(DARK_CLASS)).toBe(true)
  })
})
