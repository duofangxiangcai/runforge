import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectsStore } from './projects'
import { useAuthStore } from './auth'

function mockFetchOnce(body: unknown, ok = true, status = 200) {
  return vi.fn(async () => ({
    ok,
    status,
    text: async () => JSON.stringify(body),
  })) as unknown as typeof fetch
}

describe('useProjectsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const auth = useAuthStore()
    auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
    // The bearer is the session token the backend issued at sign-in, never one built from the name.
    auth.token = 'session-admin'
  })

  it('load: populates projects on success', async () => {
    globalThis.fetch = mockFetchOnce([
      {
        id: 1,
        key: 'k',
        name: 'n',
        description: '',
        status: 'active',
        createdAt: '',
        createdBy: 'admin',
      },
    ])
    const store = useProjectsStore()
    await store.load()
    expect(store.projects).toHaveLength(1)
    expect(store.error).toBeNull()
  })

  it('load: sets error on failure', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ message: 'boom' }),
    })) as unknown as typeof fetch
    const store = useProjectsStore()
    await store.load()
    expect(store.error).toBe('boom')
  })

  it('create: POSTs with the bearer token then reloads', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([]),
    })) as unknown as typeof fetch
    globalThis.fetch = fetchMock
    const store = useProjectsStore()
    await store.create({ key: 'p', name: 'P', description: '' })
    const firstCall = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(firstCall[0]).toBe('/api/projects')
    expect(firstCall[1].method).toBe('POST')
    expect(firstCall[1].headers.Authorization).toBe('Bearer session-admin')
  })

  it('archive: issues DELETE to the project id', async () => {
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      return callCount === 1
        ? { ok: true, status: 204, text: async () => JSON.stringify({}) }
        : { ok: true, status: 200, text: async () => JSON.stringify([]) }
    }) as unknown as typeof fetch
    globalThis.fetch = fetchMock
    const store = useProjectsStore()
    await store.archive(7)
    const firstCall = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(firstCall[0]).toBe('/api/projects/7')
    expect(firstCall[1].method).toBe('DELETE')
    expect(store.projects).toEqual([])
    expect(store.error).toBeNull()
  })
  // Two projects' member dialogs opened in quick succession: the first read answering last must
  // not put its project's members under the second project's title.
  it('loadMembers: a slower read for an earlier project does not overwrite the newer one', async () => {
    const member = (projectId: number, userId: number) => ({
      projectId,
      userId,
      name: `u${userId}`,
      email: '',
      role: 'member',
      addedAt: '',
      addedBy: 'admin',
    })
    let answerFirst: (r: unknown) => void = () => {}
    let call = 0
    globalThis.fetch = vi.fn(() => {
      call += 1
      const reply = (body: unknown) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
      })
      return call === 1
        ? new Promise((r) => (answerFirst = () => r(reply([member(1, 10)]))))
        : Promise.resolve(reply([member(2, 20)]))
    }) as unknown as typeof fetch
    const store = useProjectsStore()
    const first = store.loadMembers(1)
    await store.loadMembers(2)
    answerFirst(undefined)
    await first
    expect(store.members.map((m) => m.projectId)).toEqual([2])
    expect(store.membersLoading).toBe(false)
  })
  // The projects page keeps the members tab open while another project is picked in its rail, so
  // a write's late answer for the project that was open before must not land on the one open now.
  describe('member writes for a project that is no longer shown', () => {
    const member = (projectId: number, userId: number) => ({
      projectId,
      userId,
      name: `u${userId}`,
      email: '',
      role: 'member',
      addedAt: '',
      addedBy: 'admin',
    })
    const reply = (body: unknown) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    })

    it('addMember: an answer for project 1 does not replace the members of project 2', async () => {
      let answerAdd: () => void = () => {}
      globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST')
          return new Promise((r) => (answerAdd = () => r(reply([member(1, 10), member(1, 11)]))))
        return Promise.resolve(reply([member(2, 20)]))
      }) as unknown as typeof fetch
      const store = useProjectsStore()
      const adding = store.addMember(1, 11)
      await store.loadMembers(2)
      answerAdd()
      await adding
      expect(store.members.map((m) => m.projectId)).toEqual([2])
    })

    it('removeMember: removing from project 1 does not reload project 1 over project 2', async () => {
      let answerDelete: () => void = () => {}
      const urls: string[] = []
      globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
        urls.push(`${init?.method ?? 'GET'} ${url}`)
        if (init?.method === 'DELETE')
          return new Promise((r) => (answerDelete = () => r(reply({}))))
        return Promise.resolve(
          reply(url.includes('/projects/2/') ? [member(2, 20)] : [member(1, 10)]),
        )
      }) as unknown as typeof fetch
      const store = useProjectsStore()
      const removing = store.removeMember(1, 11)
      await store.loadMembers(2)
      answerDelete()
      await removing
      expect(store.members.map((m) => m.projectId)).toEqual([2])
      expect(urls.filter((u) => u === 'GET /api/projects/1/members')).toEqual([])
    })
  })
})

// Addendum 2026-11-05 "entering many repositories", E7: copy a project.
describe('useProjectsStore.copy', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const auth = useAuthStore()
    auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
    auth.token = 'session-admin'
  })

  const copied = {
    id: 9,
    key: 'p-copy',
    name: 'P (copy)',
    description: '',
    status: 'active',
    createdAt: '',
    createdBy: 'admin',
  }

  it('POSTs the key and the name to the source, answers the copy and reloads the list', async () => {
    const calls: [string, RequestInit | undefined][] = []
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([url, init])
      const body = init?.method === 'POST' ? copied : [copied]
      return { ok: true, status: 200, text: async () => JSON.stringify(body) }
    }) as unknown as typeof fetch
    const store = useProjectsStore()
    const out = await store.copy(3, { key: 'p-copy', name: 'P (copy)' })
    expect(out).toEqual(copied)
    expect(calls[0][0]).toBe('/api/projects/3/copy')
    expect(calls[0][1]?.method).toBe('POST')
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ key: 'p-copy', name: 'P (copy)' })
    expect(calls.map(([url]) => url)).toEqual(['/api/projects/3/copy', '/api/projects'])
    expect(store.projects).toEqual([copied])
  })

  it("rejects with the server's reason and reloads nothing", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ message: 'Project key already exists: dup' }),
    }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const store = useProjectsStore()
    await expect(store.copy(3, { key: 'dup', name: 'n' })).rejects.toThrow(
      'Project key already exists: dup',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(store.error).toBe('Project key already exists: dup')
  })
})
