import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ProjectSetRefusal, useProjectsStore, type ProjectRepositorySetView } from './projects'
import { useAuthStore } from './auth'

// A project's repository set (design record 2026-11-04, §4.1): the read and the five admin writes
// under /api/projects/:id/repository-set.

function setView(over: Partial<ProjectRepositorySetView> = {}): ProjectRepositorySetView {
  return {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: { repoCap: 3, intake: false, repoTickets: false },
      repositories: [],
      lines: [{ line: 'default', label: 'Default', isDefault: true, refs: {} }],
    },
    anchor: null,
    repositories: [],
    anchorFreeze: { held: false, runs: [] },
    ...over,
  }
}

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
  auth.token = 'session-admin'
})

describe('useProjectsStore, the repository set', () => {
  it('reads the set of one project', async () => {
    const fetchMock = vi.fn(async () => reply(setView()))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const store = useProjectsStore()
    await store.loadRepositorySet(4)
    expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe('/api/projects/4/repository-set')
    expect(store.repositorySet?.set.key).toBe('sampleapp')
    expect(store.setError).toBeNull()
  })

  it('keeps a slower read of an earlier project from overwriting the newer one', async () => {
    let answerFirst: () => void = () => {}
    let call = 0
    globalThis.fetch = vi.fn(() => {
      call += 1
      return call === 1
        ? new Promise((r) => (answerFirst = () => r(reply(setView()))))
        : Promise.resolve(reply(setView({ set: { ...setView().set, projectId: 5, key: 'other' } })))
    }) as unknown as typeof fetch
    const store = useProjectsStore()
    const first = store.loadRepositorySet(4)
    await store.loadRepositorySet(5)
    answerFirst()
    await first
    expect(store.repositorySet?.set.key).toBe('other')
  })

  it.each([
    ['writeRepository', { repo: 'example/api', role: 'write' }, 'repositories', 'POST'],
    ['detachRepository', { repo: 'example/api' }, 'repositories/detach', 'POST'],
    ['writeLine', { line: 'v5', refs: {} }, 'lines', 'POST'],
    ['retireLine', { line: 'v5' }, 'lines/retire', 'POST'],
    ['writeSettings', { repoCap: 5 }, 'settings', 'PUT'],
  ] as const)(
    '%s sends its body and takes the answered set',
    async (action, body, path, method) => {
      const fetchMock = vi.fn(async () => reply(setView({ anchor: 'example/api' })))
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const store = useProjectsStore()
      await (store[action] as (id: number, b: unknown) => Promise<void>)(4, body)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe(`/api/projects/4/repository-set/${path}`)
      expect(init.method).toBe(method)
      expect(JSON.parse(String(init.body))).toEqual(body)
      expect(store.repositorySet?.anchor).toBe('example/api')
    },
  )

  // §4.1: the anchor cannot change while a lead run holds it; the page names the runs.
  it('rejects the anchor freeze with the runs that hold it', async () => {
    const runs = [{ id: 12, ticketRef: 'T-7', repo: 'example/docs', station: 'spec' }]
    globalThis.fetch = vi.fn(async () =>
      reply(
        {
          message: 'anchor: the anchor cannot change while the project has an active lead run',
          errors: [{ field: 'anchor', reason: 'held' }],
          runs,
        },
        409,
      ),
    ) as unknown as typeof fetch
    const store = useProjectsStore()
    const err = await store
      .writeRepository(4, { repo: 'example/api', role: 'write', anchor: true })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProjectSetRefusal)
    expect((err as ProjectSetRefusal).runs).toEqual(runs)
    expect((err as ProjectSetRefusal).errors).toEqual([{ field: 'anchor', reason: 'held' }])
  })
})

// Addendum 2026-11-05 "entering many repositories", E6: the namespace listing and the bulk add.
describe('useProjectsStore, many repositories at once', () => {
  it('lists the direct projects of a namespace, and its subgroups only when asked', async () => {
    const listing = {
      namespace: 'bitbucket/PSA',
      subgroups: false,
      listing: 'ok',
      truncated: false,
      projects: [{ path: 'bitbucket/PSA/person', member: null }],
    }
    const fetchMock = vi.fn(async () => reply(listing))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const store = useProjectsStore()
    await expect(store.listNamespaceProjects(4, 'bitbucket/PSA', false)).resolves.toEqual(listing)
    await store.listNamespaceProjects(4, 'bitbucket', true)
    const urls = fetchMock.mock.calls.map((c) => (c as unknown[])[0])
    expect(urls).toEqual([
      '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket%2FPSA',
      '/api/projects/4/repository-set/namespace-projects?namespace=bitbucket&subgroups=true',
    ])
  })

  it('posts the repositories with one role, answers each outcome and takes the answered set', async () => {
    const results = [
      { repo: 'bitbucket/PSA/person', role: 'read', outcome: 'added' },
      {
        repo: 'bitbucket/PSA/article',
        role: 'read',
        outcome: 'refused',
        errors: [{ field: 'repo', reason: 'no' }],
      },
    ]
    const fetchMock = vi.fn(async () =>
      reply({ results, view: setView({ anchor: 'example/api' }) }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const store = useProjectsStore()
    const out = await store.bulkAddRepositories(4, {
      repos: ['bitbucket/PSA/person', 'bitbucket/PSA/article'],
      role: 'read',
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/projects/4/repository-set/repositories/bulk')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      repos: ['bitbucket/PSA/person', 'bitbucket/PSA/article'],
      role: 'read',
    })
    expect(out).toEqual(results)
    expect(store.repositorySet?.anchor).toBe('example/api')
  })

  it('leaves the set shown alone when a newer read of the set answered first', async () => {
    let answerBulk: () => void = () => {}
    globalThis.fetch = vi.fn((url: string) =>
      url.endsWith('/repositories/bulk')
        ? new Promise(
            (r) =>
              (answerBulk = () =>
                r(reply({ results: [], view: setView({ anchor: 'from-the-add' }) }))),
          )
        : Promise.resolve(
            reply(setView({ set: { ...setView().set, projectId: 5, key: 'other' } })),
          ),
    ) as unknown as typeof fetch
    const store = useProjectsStore()
    const bulk = store.bulkAddRepositories(4, { repos: ['example/a'], role: 'read' })
    await store.loadRepositorySet(5)
    answerBulk()
    await expect(bulk).resolves.toEqual([])
    expect(store.repositorySet?.set.key).toBe('other')
    expect(store.repositorySet?.anchor).toBeNull()
  })

  it('rejects a refused bulk add with the reasons', async () => {
    globalThis.fetch = vi.fn(async () =>
      reply({ message: 'project: gone', errors: [{ field: 'project', reason: 'gone' }] }, 404),
    ) as unknown as typeof fetch
    const store = useProjectsStore()
    const err = await store
      .bulkAddRepositories(4, { repos: ['example/a'], role: 'read' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProjectSetRefusal)
  })
})
