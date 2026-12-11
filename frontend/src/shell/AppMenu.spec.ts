import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import AppMenu from './AppMenu.vue'
import { HOVER_SWITCH_DELAY_MS, locateRoute, type MenuCategory } from './menu'

const MENU: MenuCategory[] = [
  {
    id: 'overview',
    icon: 'compass',
    items: [
      {
        id: 'tickets',
        to: '/pipeline/tickets',
        icon: 'ticket-alt',
        labelKey: 'pipelineTickets.nav',
      },
      { id: 'activity', to: '/activity', icon: 'history', labelKey: 'nav.activity' },
    ],
  },
  {
    id: 'delivery',
    icon: 'route',
    items: [
      { id: 'workflow', to: '/workflow', icon: 'project-diagram', labelKey: 'nav.workflow' },
      { id: 'mr', to: '/mr', icon: 'code-merge', labelKey: 'nav.mr' },
    ],
  },
  {
    id: 'admin',
    icon: 'cogs',
    items: [{ id: 'users', to: '/users', icon: 'users', labelKey: 'nav.users' }],
  },
]

const stubs = {
  ElButton: {
    props: ['icon'],
    template: '<button type="button" :data-icon="icon"><slot /></button>',
  },
  AppIcon: { props: ['name', 'prefix', 'fixedWidth'], template: '<i :data-icon="name" />' },
  RouterLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function mountMenu(path = '/mr') {
  return mount(AppMenu, {
    props: { categories: MENU, current: locateRoute(path, MENU), path },
    attachTo: document.body,
    global: { stubs, mocks: { $t: (k: string) => k } },
  })
}

type Wrapper = ReturnType<typeof mountMenu>
const trigger = (w: Wrapper) => w.get('.app-menu__trigger')
const tabs = (w: Wrapper) => w.findAll('[role="tab"]')
const pageLinks = (w: Wrapper) => w.findAll('.app-menu__page')
const shownPages = (w: Wrapper) => pageLinks(w).map((a) => a.attributes('href'))

async function open(w: Wrapper) {
  await trigger(w).trigger('click')
}

describe('AppMenu', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('starts closed', () => {
    const w = mountMenu()
    expect(w.find('.app-menu__panel').exists()).toBe(false)
    expect(trigger(w).attributes('aria-expanded')).toBe('false')
    expect(trigger(w).attributes('aria-controls')).toBe('app-menu-panel')
  })

  // A disclosure, not an ARIA menu: the panel holds tabs and links, so the button announces no popup
  // role, and its name stays the same while aria-expanded says whether it is open.
  it('names the trigger once and announces no popup role', async () => {
    const w = mountMenu()
    expect(trigger(w).attributes('aria-label')).toBe('shell.menu.trigger')
    expect(trigger(w).attributes('aria-haspopup')).toBeUndefined()
    await open(w)
    expect(trigger(w).attributes('aria-label')).toBe('shell.menu.trigger')
  })

  it('opens on the category of the current page and lists its pages with descriptions', async () => {
    const w = mountMenu('/mr')
    await open(w)
    expect(trigger(w).attributes('aria-expanded')).toBe('true')
    const selected = tabs(w).find((t) => t.attributes('aria-selected') === 'true')
    expect(selected?.text()).toContain('shell.menu.categories.delivery.label')
    expect(selected?.text()).toContain('shell.menu.categories.delivery.description')
    expect(shownPages(w)).toEqual(['/workflow', '/mr'])
    expect(pageLinks(w)[1].text()).toContain('nav.mr')
    expect(pageLinks(w)[1].text()).toContain('shell.menu.items.mr')
  })

  it('opens on the first category for a page the menu does not list', async () => {
    const w = mountMenu('/notifications')
    await open(w)
    expect(shownPages(w)).toEqual(['/pipeline/tickets', '/activity'])
  })

  it('marks the current page', async () => {
    const w = mountMenu('/mr')
    await open(w)
    expect(pageLinks(w)[1].attributes('aria-current')).toBe('page')
    expect(pageLinks(w)[0].attributes('aria-current')).toBeUndefined()
  })

  it('switches category at once on a click', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await tabs(w)[2].trigger('click')
    expect(shownPages(w)).toEqual(['/users'])
    expect(tabs(w)[2].attributes('aria-selected')).toBe('true')
  })

  // Moving the pointer from a category to one of its pages crosses the categories below it. Switching
  // on every hover would swap the pages out from under the pointer on the way.
  it('switches on hover only once the pointer has rested on a category', async () => {
    const w = mountMenu('/mr')
    await open(w)

    await tabs(w)[2].trigger('mouseenter')
    await tabs(w)[2].trigger('mouseleave')
    vi.advanceTimersByTime(HOVER_SWITCH_DELAY_MS)
    await w.vm.$nextTick()
    expect(shownPages(w)).toEqual(['/workflow', '/mr'])

    await tabs(w)[0].trigger('mouseenter')
    vi.advanceTimersByTime(HOVER_SWITCH_DELAY_MS)
    await w.vm.$nextTick()
    expect(shownPages(w)).toEqual(['/pipeline/tickets', '/activity'])
  })

  it('closes from the scrim', async () => {
    const w = mountMenu()
    await open(w)
    await w.get('.app-menu__scrim').trigger('click')
    expect(w.find('.app-menu__panel').exists()).toBe(false)
  })

  it('closes once a page is picked', async () => {
    const w = mountMenu()
    await open(w)
    await pageLinks(w)[0].trigger('click')
    expect(w.find('.app-menu__panel').exists()).toBe(false)
  })

  it('closes when the route changes underneath it', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await w.setProps({ current: locateRoute('/users', MENU), path: '/users' })
    expect(w.find('.app-menu__panel').exists()).toBe(false)
  })

  // Back and forward between a page and its sub-page, or a new query, keep the menu entry the same.
  it('closes when the address changes within the same menu entry', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await w.setProps({ path: '/mr?state=merged' })
    expect(w.find('.app-menu__panel').exists()).toBe(false)
  })

  // Not every browser focuses a button it was clicked on (Safari, Firefox on macOS), so a press
  // elsewhere cannot be detected through focus alone.
  it('closes on a press outside it, and not on one inside it', async () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    const w = mountMenu()
    await open(w)

    w.get('.app-menu__pages').element.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find('.app-menu__panel').exists()).toBe(true)

    outside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find('.app-menu__panel').exists()).toBe(false)
    outside.remove()
  })

  it('closes on Escape and hands focus back to the trigger', async () => {
    const w = mountMenu()
    await open(w)
    await w.vm.$nextTick()
    await w.get('.app-menu__panel').trigger('keydown', { key: 'Escape' })
    expect(w.find('.app-menu__panel').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger(w).element)
  })

  it('closes on Escape pressed anywhere, not only inside the menu', async () => {
    const w = mountMenu()
    await open(w)
    document.body.focus()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find('.app-menu__panel').exists()).toBe(false)
  })

  it('leaves Escape alone once it is closed', async () => {
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    const w = mountMenu()
    await open(w)
    await trigger(w).trigger('click')

    elsewhere.focus()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })

  it('moves focus to the selected category when it opens', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await w.vm.$nextTick()
    expect(document.activeElement).toBe(tabs(w)[1].element)
  })

  it('walks the categories with the arrow keys and steps into the pages and back', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await w.vm.$nextTick()

    await tabs(w)[1].trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(tabs(w)[2].element)
    expect(shownPages(w)).toEqual(['/users'])

    // Wraps around at either end.
    await tabs(w)[2].trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(tabs(w)[0].element)
    await tabs(w)[0].trigger('keydown', { key: 'ArrowUp' })
    expect(document.activeElement).toBe(tabs(w)[2].element)

    await tabs(w)[2].trigger('keydown', { key: 'ArrowRight' })
    expect(document.activeElement).toBe(pageLinks(w)[0].element)
    await pageLinks(w)[0].trigger('keydown', { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tabs(w)[2].element)
  })

  it('walks the pages with the arrow keys', async () => {
    const w = mountMenu('/mr')
    await open(w)
    await w.vm.$nextTick()
    await tabs(w)[1].trigger('keydown', { key: 'ArrowRight' })

    await pageLinks(w)[0].trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(pageLinks(w)[1].element)
    await pageLinks(w)[1].trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(pageLinks(w)[0].element)
  })

  it('keeps only the selected category in the tab order', async () => {
    const w = mountMenu('/mr')
    await open(w)
    expect(tabs(w).map((t) => t.attributes('tabindex'))).toEqual(['-1', '0', '-1'])
  })

  describe('on a narrow screen, where the categories sit in a row', () => {
    beforeEach(() => {
      vi.stubGlobal(
        'matchMedia',
        vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
      )
    })

    it('announces the row as horizontal', async () => {
      const w = mountMenu('/mr')
      await open(w)
      expect(w.get('[role="tablist"]').attributes('aria-orientation')).toBe('horizontal')
    })

    it('walks the categories with left and right, and steps down into the pages', async () => {
      const w = mountMenu('/mr')
      await open(w)
      await w.vm.$nextTick()

      await tabs(w)[1].trigger('keydown', { key: 'ArrowRight' })
      expect(document.activeElement).toBe(tabs(w)[2].element)
      await tabs(w)[2].trigger('keydown', { key: 'ArrowLeft' })
      expect(document.activeElement).toBe(tabs(w)[1].element)

      await tabs(w)[1].trigger('keydown', { key: 'ArrowDown' })
      expect(document.activeElement).toBe(pageLinks(w)[0].element)
    })
  })
})
