import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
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
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
  ElMessage: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
  ElMessageBox: { confirm: vi.fn() },
}))

vi.mock('@/composables/useTimeFormat', () => ({
  useTimeFormat: () => ({ dateTime: (iso: string) => 'fmt:' + iso }),
}))

// A signed-in Admin, mocked at the module level rather than through a real Pinia instance: every
// view in this repo that touches useAuthStore does it this way.
const { currentRole } = vi.hoisted(() => ({ currentRole: { value: 'Admin' } }))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentUser: { username: 'admin', name: 'A', side: 'DE', role: currentRole.value },
    token: 'session-admin',
    isAdmin: currentRole.value === 'Admin',
  }),
}))

import { ElMessage, ElMessageBox } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { demoToken } from '@/agent/runStatus'
import UsersView from './UsersView.vue'

// The token UsersView.vue must send: computed the same way the view computes it (the signed-in
// session's token), not hardcoded twice over: a wrong value on both sides would still pass.
const EXPECTED_TOKEN = demoToken('admin')

const ACCOUNTS = [
  {
    username: 'alice@example.com',
    name: 'Anna Admin',
    role: 'Admin',
    side: 'DE',
    authSource: 'sso',
    groups: ['/example/ai-workbench-admins'],
    lastLoginAt: '2026-08-12T00:00:00.000Z',
  },
  {
    username: 'bob@example.com',
    name: 'Li Dev',
    role: 'Viewer',
    side: 'CN',
    authSource: 'sso',
    groups: [],
    lastLoginAt: '2026-08-12T00:00:00.000Z',
  },
]

// Deliberately disjoint from ACCOUNTS' groups: '/example/ai-workbench-admins' above is already rendered
// by the accounts card, so asserting on it here would pass even if the mapping table never rendered
// a single row (fix round 1, finding 2). This group path and updatedBy value appear nowhere else.
const MAPPINGS = [
  {
    groupPath: '/example/only-in-mapping',
    role: 'Admin',
    updatedAt: '2026-08-12T00:00:00.000Z',
    updatedBy: 'grp-admin',
  },
]

function stubFetch(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    // Every /api/auth/... call is admin-gated server-side (AuthService.bearer throws
    // UnauthorizedException with no header) — a stub that answered `ok: true` regardless is exactly
    // what let the missing-header bug ship unnoticed. Reject here too, so a regression fails loudly
    // (an unhandled rejection / a caught error toast) instead of quietly rendering empty tables.
    // `/api/users` joined the gated set with finding F-01 — it used to answer anonymously, which is
    // exactly what the finding was about. Same posture as the auth routes: no header, no answer.
    if (url.startsWith('/api/auth/') || url.startsWith('/api/users')) {
      const header = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (!header) {
        throw new Error(`missing Authorization header on ${url}`)
      }
    }
    const body = url.startsWith('/api/auth/accounts')
      ? ACCOUNTS
      : url.startsWith('/api/auth/group-roles') && (init?.method ?? 'GET') === 'GET'
        ? MAPPINGS
        : url.startsWith('/api/users')
          ? []
          : (overrides[url] ?? { ok: true })
    return { ok: true, text: async () => JSON.stringify(body) } as Response
  })
}

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElCard: { props: ['title'], template: '<section>{{ title }}<slot /></section>' },
  // Renders every row through the column templates the real UiList would project into named
  // slots, with each cell tagged `cell-<prop>` — enough to assert on the *actual* markup a scoped
  // slot produces (e.g. a stray edit button in the role cell), not just that a prop was passed. The
  // original stub here dumped each row as raw JSON and never invoked a single slot, so it could not
  // have caught an editor even if one had been added (fix round 1, finding 1).
  // `toolbar-right` is projected OUTSIDE the table, where the real UiList puts it: an assertion
  // below counts the buttons inside the accounts table and must not start seeing toolbar buttons.
  // Without this slot the stub could not see the toolbar at all — the same blind spot the row
  // templates had before (see the note above), and the one that let an ungated "Add user" button
  // through (QA-F03).
  WorkTable: {
    props: ['data', 'columns', 'loading'],
    template: `
      <div>
        <slot name="toolbar-right" />
        <table>
          <tr v-for="r in data" :key="r.username || r.groupPath">
            <td v-for="col in columns" :key="col.prop" :class="'cell-' + col.prop">
              <slot v-if="col.template" :name="col.template" :row="r" />
              <template v-else>{{ r[col.prop] }}</template>
            </td>
          </tr>
        </table>
      </div>
    `,
  },
  ElButton: { template: '<button @click="$emit(\'click\')"><slot /></button>' },
  ElTabs: true,
  ElAlert: { template: '<div class="alert"><slot /></div>' },
  ElInput: true,
  ElSelect: true,
  ElTag: { template: '<span><slot /></span>' },
  ElDialog: true,
  ElForm: true,
  ElFormItem: true,
}

describe('UsersView', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('loads and renders the read-only login accounts', async () => {
    vi.stubGlobal('fetch', stubFetch())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(w.html()).toContain('alice@example.com')
    expect(w.html()).toContain('/example/ai-workbench-admins')
  })

  // No entry point for changing an individual account's role may appear on this page -- that is the second source of authority this design explicitly rejected.
  // Structural, not string-based: the account list is the first UiList/<table> on the page, and
  // every cell it renders goes through the real column templates (see the UiList stub above), so
  // an editor rendered via any slot, any i18n key, or an icon-only button all land in this DOM.
  it('offers no per-account role editor', async () => {
    vi.stubGlobal('fetch', stubFetch())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()

    const accountsTable = w.findAll('table')[0]
    const roleCell = accountsTable.find('.cell-role')
    expect(roleCell.exists()).toBe(true)
    // (b) no interactive control anywhere the account rows render, and specifically none in the role
    // cell — this catches an icon-only or differently-labelled editor, not just one keyed the way we
    // guessed.
    expect(roleCell.find('button').exists()).toBe(false)
    expect(roleCell.find('input').exists()).toBe(false)
    expect(roleCell.find('select').exists()).toBe(false)
    expect(accountsTable.findAll('button')).toHaveLength(0)
    expect(accountsTable.findAll('input')).toHaveLength(0)
    expect(accountsTable.findAll('select')).toHaveLength(0)

    // (a) no mutating request against /api/auth/accounts occurred, checked across every recorded
    // fetch call (not just the loads at mount time).
    const calls = (fetch as unknown as { mock: { calls: [string, RequestInit?][] } }).mock.calls
    const accountMutations = calls.filter(
      (c) => c[0].startsWith('/api/auth/accounts') && (c[1]?.method ?? 'GET') !== 'GET',
    )
    expect(accountMutations).toEqual([])

    // Secondary (kept, but not load-bearing on its own): no stray editor string either.
    expect(w.html()).not.toContain('users.editAccountRole')
  })

  // The blocker this round of review found: the loaders/writes called bare fetch() with no bearer, so
  // the backend's admin gate (AuthService.bearer -> UnauthorizedException) rejected every call and the
  // page silently rendered empty tables. Assert the header on every call, not just the loads at mount
  // time, and exercise the writes too.
  it('sends the signed-in user bearer token on every /api/auth/... call', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()

    const vm = w.vm as unknown as {
      mappingForm: { groupPath: string; role: string }
      saveMapping: () => Promise<void>
      clearMapping: (row: {
        groupPath: string
        role: string
        updatedAt: string
        updatedBy: string
      }) => Promise<void>
    }
    vm.mappingForm.groupPath = '/example/new'
    vm.mappingForm.role = 'Admin'
    await vm.saveMapping()
    await vm.clearMapping(MAPPINGS[0])

    const authCalls = f.mock.calls.filter((c) => c[0].startsWith('/api/auth/'))
    expect(authCalls.length).toBeGreaterThanOrEqual(4) // accounts, group-roles (GET), PUT, PUT clear
    for (const [, init] of authCalls) {
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
        `Bearer ${EXPECTED_TOKEN}`,
      )
    }
  })

  it('renders the configured group mapping', async () => {
    vi.stubGlobal('fetch', stubFetch())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    // Both values are unique to the MAPPINGS fixture — neither appears anywhere in ACCOUNTS — so this
    // can only pass if the mapping table actually loaded and rendered the row.
    expect(w.html()).toContain('/example/only-in-mapping')
    expect(w.html()).toContain('grp-admin')
  })

  it('PUTs a clear request with the group path in the body, not the URL', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    const vm = w.vm as unknown as {
      clearMapping: (row: {
        groupPath: string
        role: string
        updatedAt: string
        updatedBy: string
      }) => Promise<void>
    }
    await vm.clearMapping(MAPPINGS[0])
    const clear = f.mock.calls.find((c) => c[0] === '/api/auth/group-roles/clear')
    expect(clear).toBeTruthy()
    expect(clear?.[1]?.method).toBe('PUT')
    expect(JSON.parse(String(clear?.[1]?.body))).toEqual({ groupPath: MAPPINGS[0].groupPath })
  })

  it('PUTs a new mapping with the group path in the body', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    const vm = w.vm as unknown as {
      mappingForm: { groupPath: string; role: string }
      saveMapping: () => Promise<void>
    }
    vm.mappingForm.groupPath = '/example/new'
    vm.mappingForm.role = 'Admin'
    await vm.saveMapping()
    const put = f.mock.calls.find((c) => c[1]?.method === 'PUT')
    expect(put?.[0]).toBe('/api/auth/group-roles')
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ groupPath: '/example/new', role: 'Admin' })
  })
})

// F-01: the member-directory loader and all three writes called bare fetch() with no bearer, because
// the backend accepted them anonymously. The backend now authenticates every /api/users route, so a
// missing header here is a silently empty roster and a write that 401s. Asserted across every
// recorded call, writes included — not just the load at mount time.
describe('UsersView — member directory is authenticated (F-01)', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('sends the signed-in user bearer token on every /api/users call', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()

    const vm = w.vm as unknown as {
      save: (values: {
        id: number | null
        name: string
        email: string
        role: string
      }) => Promise<false | void>
      remove: (row: { id: number | null }) => Promise<void>
    }
    await vm.save({
      id: null,
      name: 'Grace Example',
      email: 'grace@example.com',
      role: 'DE Developer',
    })
    await vm.save({ id: 2, name: 'B. Example', email: 'bob@example.com', role: 'DE Developer' })
    await vm.remove({ id: 2 })

    const userCalls = f.mock.calls.filter((c) => c[0].startsWith('/api/users'))
    // mount load + POST + its reload + PUT + its reload + DELETE + its reload
    expect(userCalls.length).toBeGreaterThanOrEqual(4)
    for (const [url, init] of userCalls) {
      expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
        `Bearer ${EXPECTED_TOKEN}`,
      )
      expect(url).toBeTruthy()
    }
  })

  it('keeps the JSON content type on writes alongside the bearer', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()

    const vm = w.vm as unknown as {
      save: (values: {
        id: number | null
        name: string
        email: string
        role: string
      }) => Promise<false | void>
    }
    await vm.save({
      id: null,
      name: 'Grace Example',
      email: 'grace@example.com',
      role: 'DE Developer',
    })

    const post = f.mock.calls.find((c) => c[1]?.method === 'POST')
    const headers = post?.[1]?.headers as Record<string, string> | undefined
    expect(headers?.['Content-Type']).toBe('application/json')
    expect(headers?.Authorization).toBe(`Bearer ${EXPECTED_TOKEN}`)
  })
})

// Once the server made /api/users writes Admin-only (F-01), this page gained two failure modes that
// could not happen before: back then the routes were open to everyone and always succeeded.
describe('UsersView - how a refused write is surfaced (post F-01)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    currentRole.value = 'Admin'
  })

  it('does not claim success when the server refuses the deactivation', async () => {
    const f = vi.fn(async (url: string) => {
      if (url.startsWith('/api/users/'))
        return { ok: false, status: 403, text: async () => JSON.stringify({}) } as Response
      return { ok: true, text: async () => JSON.stringify([]) } as Response
    })
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    const vm = w.vm as unknown as { remove: (row: { id: number }) => Promise<void> }
    await vm.remove({ id: 1 })
    expect(ElMessage.success).not.toHaveBeenCalled()
    expect(ElMessage.error).toHaveBeenCalled()
  })

  // The roster needs rows: with none, the actions column never renders at all and the assertion
  // would pass regardless of role.
  const ROWS = [{ id: 1, name: 'A. Example', email: 'alice@example.com', role: 'CN Developer' }]
  const withRows = () =>
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/auth/') || url.startsWith('/api/users')) {
        if (!(init?.headers as Record<string, string> | undefined)?.Authorization) {
          throw new Error(`missing Authorization header on ${url}`)
        }
      }
      const body = url.startsWith('/api/auth/accounts')
        ? ACCOUNTS
        : url.startsWith('/api/auth/group-roles')
          ? MAPPINGS
          : url.startsWith('/api/users')
            ? ROWS
            : { ok: true }
      return { ok: true, text: async () => JSON.stringify(body) } as Response
    })

  it('shows the directory edit / deactivate buttons to an Admin (control)', async () => {
    vi.stubGlobal('fetch', withRows())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(w.find('.users-actions').exists()).toBe(true)
  })

  it('hides the directory edit / deactivate buttons from a non-Admin', async () => {
    currentRole.value = 'CN Developer'
    vi.stubGlobal('fetch', withRows())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(w.find('.users-actions').exists()).toBe(false)
  })

  // The toolbar button opens the same Admin-only POST the row buttons above are gated on, so it has
  // to be gated on the same thing. It was not (QA-F03): a non-Admin could open the dialog, fill the
  // whole form, and only learn on Save that the server refuses it.
  const addButtons = (w: ReturnType<typeof mount>) =>
    w.findAll('button').filter((b) => b.text() === 'users.addUser')

  it('shows the add-user button to an Admin (control)', async () => {
    vi.stubGlobal('fetch', withRows())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(addButtons(w)).toHaveLength(1)
  })

  it('hides the add-user button from a non-Admin', async () => {
    currentRole.value = 'CN Developer'
    vi.stubGlobal('fetch', withRows())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(addButtons(w)).toHaveLength(0)
  })
})

describe('UsersView - confirm before destructive actions and load failures', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    currentRole.value = 'Admin'
  })

  type Vm = {
    confirmRemove: (row: { id: number; name: string }) => Promise<void>
    confirmClear: (row: (typeof MAPPINGS)[0]) => Promise<void>
  }

  it('does not deactivate when the confirm is cancelled', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    await (w.vm as unknown as Vm).confirmRemove({ id: 7, name: 'X' })
    expect(f.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(false)
  })

  it('deactivates after the confirm is accepted', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    await (w.vm as unknown as Vm).confirmRemove({ id: 7, name: 'X' })
    expect(f.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(true)
  })

  it('does not clear a mapping when the confirm is cancelled', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    await (w.vm as unknown as Vm).confirmClear(MAPPINGS[0])
    expect(f.mock.calls.some((c) => c[0] === '/api/auth/group-roles/clear')).toBe(false)
  })

  it('shows a load failure instead of an empty table', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: false,
            status: 500,
            statusText: 'Server Error',
            text: async () => '{}',
          }) as Response,
      ),
    )
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(w.find('[data-test="load-error-detail"]').text()).toContain('500')
    expect(w.findAll('table')).toHaveLength(0)
  })

  it('formats the last sign-in through the time formatter', async () => {
    vi.stubGlobal('fetch', stubFetch())
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    expect(w.html()).toContain('fmt:2026-08-12T00:00:00.000Z')
  })

  it('does not send a group path without a leading slash', async () => {
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()
    const vm = w.vm as unknown as {
      mappingForm: { groupPath: string }
      saveMapping: () => Promise<void>
    }
    vm.mappingForm.groupPath = 'no-slash'
    await vm.saveMapping()
    expect(f.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false)
  })
})

// The group -> role mapping card grants roles (Admin included) and every /api/auth/group-roles call
// is Admin-only server-side. Non-Admins must neither see the card nor trigger the request.
describe('UsersView - the group mapping card is Admin-only', () => {
  beforeEach(() => vi.restoreAllMocks())
  afterEach(() => {
    currentRole.value = 'Admin'
  })

  it.each(['Viewer', 'DE Developer', 'CN Developer'])(
    'draws no mapping card and reads no mappings for a %s',
    async (role) => {
      currentRole.value = role
      const f = stubFetch()
      vi.stubGlobal('fetch', f)
      const w = mount(UsersView, { global: { stubs } })
      await flushPromises()

      expect(w.html()).not.toContain('users.groupMapping')
      expect(f.mock.calls.filter((c) => c[0].startsWith('/api/auth/group-roles'))).toEqual([])
      expect(w.html()).toContain('alice@example.com')
    },
  )

  it('draws it and loads it for an Admin', async () => {
    currentRole.value = 'Admin'
    const f = stubFetch()
    vi.stubGlobal('fetch', f)
    const w = mount(UsersView, { global: { stubs } })
    await flushPromises()

    expect(w.html()).toContain('users.groupMapping')
    expect(w.html()).toContain('/example/only-in-mapping')
    expect(f.mock.calls.some((c) => c[0].startsWith('/api/auth/group-roles'))).toBe(true)
  })
})
