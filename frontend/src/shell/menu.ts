// The catalogue behind the top bar's menu: every page of the workbench, grouped by what a person is
// doing when they go there. The menu panel shows a category's name, description and pages; the bar
// shows where the current route sits in it.
//
// Admin-only entries are hidden from members because every route behind them is admin-gated
// server-side (descriptors name images and commands, forms decide what an approver is asked,
// approval configs decide who approves). The server is the real gate; hiding only avoids a link that
// answers 403. Manual tasks is deliberately NOT admin-only: it is a person's own inbox.
//
// Icon names are resolved by AppIcon against the registered Element Plus icon aliases.

export interface MenuItem {
  id: string
  /** Route path. A deeper path (`/ai-tools/diagram`) counts as this page. */
  to: string
  icon: string
  /** Pages reuse the label their own catalogue already carries, so the menu and the page agree. */
  labelKey: string
  adminOnly?: boolean
  /** Hidden unless the named backend feature is switched on. */
  requires?: 'logging'
}

export interface MenuCategory {
  id: string
  icon: string
  items: MenuItem[]
}

/** How long the pointer has to rest on a category before its pages replace the ones on show. */
export const HOVER_SWITCH_DELAY_MS = 150

export const categoryLabelKey = (c: MenuCategory) => `shell.menu.categories.${c.id}.label`
export const categoryDescriptionKey = (c: MenuCategory) =>
  `shell.menu.categories.${c.id}.description`
export const itemDescriptionKey = (i: MenuItem) => `shell.menu.items.${i.id}`

export const MENU: MenuCategory[] = [
  {
    id: 'pipeline',
    icon: 'stream',
    items: [
      {
        id: 'pipeline',
        to: '/pipeline',
        icon: 'stream',
        labelKey: 'nav.pipeline',
      },
      {
        id: 'pipelineTickets',
        to: '/pipeline/tickets',
        icon: 'ticket-alt',
        labelKey: 'pipelineTickets.nav',
      },
      {
        id: 'pendingItems',
        to: '/pipeline/pending-items',
        icon: 'clipboard-list',
        labelKey: 'pendingItems.nav',
      },
      {
        id: 'ledgers',
        to: '/pipeline/ledgers',
        icon: 'book-open',
        labelKey: 'ledgers.nav',
      },
      {
        id: 'toolchainImages',
        to: '/toolchain-images',
        icon: 'toolbox',
        labelKey: 'toolchain.nav',
      },
    ],
  },
  {
    id: 'ai',
    icon: 'brain',
    items: [
      {
        id: 'knowledge',
        to: '/knowledge',
        icon: 'book',
        labelKey: 'nav.knowledge',
      },
    ],
  },
  {
    id: 'delivery',
    icon: 'route',
    items: [
      {
        id: 'manualTasks',
        to: '/manual-tasks',
        icon: 'inbox',
        labelKey: 'manualTasks.nav',
      },
      {
        id: 'harness',
        to: '/harness',
        icon: 'tachometer-alt',
        labelKey: 'nav.harness',
      },
      {
        id: 'mr',
        to: '/mr',
        icon: 'code-merge',
        labelKey: 'nav.mr',
      },
      {
        id: 'terminal',
        to: '/terminal',
        icon: 'terminal',
        labelKey: 'nav.terminal',
      },
    ],
  },
  {
    id: 'admin',
    icon: 'cogs',
    items: [
      {
        id: 'activity',
        to: '/activity',
        icon: 'history',
        labelKey: 'nav.activity',
      },
      {
        id: 'users',
        to: '/users',
        icon: 'users',
        labelKey: 'nav.users',
      },
      {
        id: 'aiProviders',
        to: '/ai-providers',
        icon: 'plug',
        labelKey: 'nav.aiProviders',
      },
      {
        id: 'logs',
        to: '/logs',
        icon: 'file-alt',
        labelKey: 'nav.logs',
        adminOnly: true,
        requires: 'logging',
      },
      {
        id: 'projects',
        to: '/projects',
        icon: 'folder',
        labelKey: 'nav.projects',
        adminOnly: true,
      },
    ],
  },
]

const NO_FEATURES: { logging: boolean } = { logging: false }

/** The menu as this person sees it: admin-only pages filtered out, and empty categories with them. */
export function visibleMenu(
  isAdmin: boolean,
  features?: { logging: boolean },
  menu: MenuCategory[] = MENU,
): MenuCategory[] {
  const enabled = features ?? NO_FEATURES
  return menu
    .map((c) => ({
      ...c,
      items: c.items.filter(
        (i) => (isAdmin || !i.adminOnly) && (!i.requires || enabled[i.requires]),
      ),
    }))
    .filter((c) => c.items.length > 0)
}

export interface MenuLocation {
  category: MenuCategory
  item: MenuItem
}

/** Where a route path sits in the menu; null for pages it does not list (login, notifications). */
export function locateRoute(path: string, menu: MenuCategory[]): MenuLocation | null {
  let best: MenuLocation | null = null
  for (const category of menu) {
    for (const item of category.items) {
      // The home page owns '/' only, or it would be the parent of every path.
      const matches =
        item.to === '/' ? path === '/' : path === item.to || path.startsWith(`${item.to}/`)
      if (matches && (!best || item.to.length > best.item.to.length)) best = { category, item }
    }
  }
  return best
}
