import { describe, expect, it } from 'vitest'
import { routes } from '@/router'
import { messages, supportedLocales } from '@/i18n'
import {
  MENU,
  categoryDescriptionKey,
  categoryLabelKey,
  itemDescriptionKey,
  locateRoute,
  visibleMenu,
  type MenuCategory,
} from './menu'

type Tree = { [k: string]: string | Tree }
const message = (locale: string, key: string) =>
  key.split('.').reduce<unknown>((n, k) => (n as Tree | undefined)?.[k], messages[locale as 'en'])

const allItems = (menu: MenuCategory[]) => menu.flatMap((c) => c.items)
const routePaths = routes.map((r) => r.path)

describe('menu catalogue', () => {
  it('lists every page exactly once', () => {
    const targets = allItems(MENU).map((i) => i.to)
    expect(new Set(targets).size).toBe(targets.length)
  })

  it('points every entry at a real route', () => {
    for (const item of allItems(MENU)) expect(routePaths, item.to).toContain(item.to)
  })

  // These pages were in the old top-bar rail. Settings moved to the user menu, it is a person's own
  // connections rather than a page of the workbench, and the pipeline page replaced the workflow page.
  it('still offers every page the old rail offered', () => {
    const targets = allItems(MENU).map((i) => i.to)
    expect(targets).toEqual(
      expect.arrayContaining([
        '/knowledge',
        '/harness',
        '/pipeline/tickets',
        '/mr',
        '/pipeline',
        '/manual-tasks',
        '/pipeline/pending-items',
        '/pipeline/ledgers',
        '/activity',
        '/terminal',
        '/users',
        '/ai-providers',
        '/projects',
      ]),
    )
    expect(targets).not.toContain('/settings')
    expect(targets).not.toContain('/workflow')
  })

  it('marks every route the router refuses to members as admin-only', () => {
    const adminRoutes = routes.filter((r) => r.meta?.adminOnly).map((r) => r.path)
    for (const path of adminRoutes) {
      const item = allItems(MENU).find((i) => i.to === path)
      if (item) expect(item.adminOnly, path).toBe(true)
    }
  })

  it('has a label and a description for every category and page in every locale', () => {
    const missing: string[] = []
    for (const locale of supportedLocales) {
      for (const c of MENU) {
        for (const key of [categoryLabelKey(c), categoryDescriptionKey(c)]) {
          if (typeof message(locale, key) !== 'string') missing.push(`${locale}:${key}`)
        }
        for (const i of c.items) {
          for (const key of [i.labelKey, itemDescriptionKey(i)]) {
            if (typeof message(locale, key) !== 'string') missing.push(`${locale}:${key}`)
          }
        }
      }
    }
    expect(missing).toEqual([])
  })
})

describe('visibleMenu', () => {
  it('shows the admin-only pages to an admin', () => {
    const targets = allItems(visibleMenu(true)).map((i) => i.to)
    expect(targets).toContain('/projects')
  })

  it('hides them from everyone else', () => {
    const targets = allItems(visibleMenu(false)).map((i) => i.to)
    expect(targets).not.toContain('/projects')
    expect(targets).toContain('/manual-tasks')
  })

  it('drops a category that has nothing left to show', () => {
    const menu: MenuCategory[] = [
      {
        id: 'admin',
        icon: 'cogs',
        items: [{ id: 'users', to: '/users', icon: 'users', labelKey: 'x', adminOnly: true }],
      },
    ]
    expect(visibleMenu(false, undefined, menu)).toEqual([])
    expect(visibleMenu(true, undefined, menu)).toHaveLength(1)
  })
})

describe('logs menu entry', () => {
  const hasLogs = (isAdmin: boolean, logging: boolean) =>
    allItems(visibleMenu(isAdmin, { logging })).some((i) => i.id === 'logs')

  it('shows only to an admin while the logging switch is on', () => {
    expect(hasLogs(true, false)).toBe(false)
    expect(hasLogs(true, true)).toBe(true)
    expect(hasLogs(false, true)).toBe(false)
  })
})

describe('locateRoute', () => {
  it('finds the category and page of a path', () => {
    const hit = locateRoute('/mr', MENU)
    expect(hit?.item.to).toBe('/mr')
    expect(hit?.category.items).toContain(hit?.item)
  })

  it('counts a sub-page as its parent page', () => {
    expect(locateRoute('/pipeline/tickets/T-42', MENU)?.item.to).toBe('/pipeline/tickets')
  })

  it('does not claim the root path, which redirects to the ticket desk', () => {
    expect(locateRoute('/', MENU)).toBeNull()
    expect(locateRoute('/notifications', MENU)).toBeNull()
  })

  it('does not take a shared prefix for a parent page', () => {
    // '/pipeline/ledgers' starts with '/pipeline' but is a page of its own.
    expect(locateRoute('/pipeline/ledgers', MENU)?.item.to).toBe('/pipeline/ledgers')
    expect(locateRoute('/workflowish', MENU)).toBeNull()
  })
})
