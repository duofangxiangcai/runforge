// Pins the /my-approvals -> /manual-tasks redirect (Task 14). Built over the app's own `routes`
// table with a fresh memory-history router, rather than the exported singleton: the singleton also
// wires the auth guard (router/index.ts's beforeEach), which would send an unauthenticated push to
// /login before it ever reached the redirect -- a concern this test has no business exercising.
//
// Real route `path`/`name`/`redirect` entries are kept as-is; only the lazy `component: () =>
// import(...)` loaders are swapped for a trivial stub. `router.push` runs every matched record's
// component loader as part of resolving the navigation (whether or not anything renders it), and the
// real loaders pull in the ui-kit chain, which imports element-plus CSS -- unparseable outside
// a bundler, the same reason every other view spec stubs ui-kit rather than importing it.
import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router'
import { routes } from './index'
import { guardDecision } from '@/auth/guard'

function stubComponents(rs: RouteRecordRaw[]): RouteRecordRaw[] {
  return rs.map((r) =>
    'component' in r && r.component ? { ...r, component: { template: '<div />' } } : r,
  )
}

function makeRouter() {
  return createRouter({ history: createMemoryHistory(), routes: stubComponents(routes) })
}

describe('router', () => {
  it('sends an unknown path to the ticket desk instead of rendering an empty view', async () => {
    const router = makeRouter()
    await router.push('/no-such-page')
    expect(router.currentRoute.value.name).toBe('pipeline-tickets')
  })

  it('sends the root path to the ticket desk', async () => {
    const router = makeRouter()
    await router.push('/')
    expect(router.currentRoute.value.name).toBe('pipeline-tickets')
  })

  it('resolves /my-approvals to the manual tasks page', async () => {
    const router = makeRouter()
    await router.push('/my-approvals')
    expect(router.currentRoute.value.name).toBe('manual-tasks')
  })

  // The guard is `guardDecision` fed with `meta.adminOnly && !isAdmin` (router/index.ts beforeEach).
  const blocked = (path: string, isAdmin: boolean) => {
    const meta = makeRouter().resolve(path).meta
    return guardDecision(path, path, true, meta.adminOnly === true && !isAdmin)
  }

  it('marks /projects adminOnly', () => {
    expect(makeRouter().resolve('/projects').meta.adminOnly).toBe(true)
  })

  it('lets an admin reach /projects', () => {
    expect(blocked('/projects', true)).toBeNull()
  })

  it('redirects a non-admin from /projects to the ticket desk', () => {
    expect(blocked('/projects', false)).toEqual({ path: '/pipeline/tickets' })
  })

  it('leaves other routes alone for a non-admin', () => {
    for (const p of ['/', '/pipeline/tickets', '/mr', '/manual-tasks', '/knowledge']) {
      expect(blocked(p, false)).toBeNull()
    }
  })

  it('still sends an unauthenticated visitor to login first', () => {
    expect(guardDecision('/projects', '/projects', false, true)).toEqual({
      path: '/login',
      query: { redirect: '/projects' },
    })
  })
})
