import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from './auth'
import { useDependencyScanStore, type DependantsAnswer } from './dependencyScan'

// The dependants of a repository (addendum 2026-11-05, E6): read from the stored artifact index by
// GET /api/projects/:id/dependency-scan/dependants. A 409 naming `scanFirst` is no failure but an
// answer: the index has to be refreshed by a scan first.

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

function answer(over: Partial<DependantsAnswer> = {}): DependantsAnswer {
  return {
    repo: 'example/lib',
    transitive: false,
    indexedSha: 'abc',
    indexedAt: '2026-11-05T00:00:00.000Z',
    headCheck: 'current',
    truncated: false,
    dependants: [
      {
        project: 'example/svc-a',
        depth: 1,
        via: 'example/lib',
        member: null,
        edges: [
          {
            consumer: 'example/svc-a',
            provider: 'example/lib',
            kind: 'dependency',
            evidence: [
              { path: 'pom.xml', section: 'dependencies', coordinate: 'de.example:lib-api' },
            ],
          },
        ],
      },
    ],
    ...over,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
  auth.token = 'session-admin'
})

describe('useDependencyScanStore, the dependants of a repository', () => {
  it('asks for the direct dependants, and transitive ones only when asked', async () => {
    const fetchMock = vi.fn(async () => reply(answer()))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const store = useDependencyScanStore()
    await expect(store.listDependants(4, 'example/lib', false)).resolves.toEqual({
      ok: true,
      answer: answer(),
    })
    await store.listDependants(4, 'Example/Lib', true)
    expect(fetchMock.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      '/api/projects/4/dependency-scan/dependants?repo=example%2Flib',
      '/api/projects/4/dependency-scan/dependants?repo=Example%2FLib&transitive=true',
    ])
  })

  it('answers "run a scan first" with the reason the server names', async () => {
    globalThis.fetch = vi.fn(async () =>
      reply(
        {
          message: 'index: the index does not hold example/lib; run a scan first',
          errors: [
            { field: 'index', reason: 'the index does not hold example/lib; run a scan first' },
          ],
          scanFirst: 'not-indexed',
        },
        409,
      ),
    ) as unknown as typeof fetch
    const store = useDependencyScanStore()
    await expect(store.listDependants(4, 'example/lib', false)).resolves.toEqual({
      ok: false,
      scanFirst: 'not-indexed',
      reason: 'the index does not hold example/lib; run a scan first',
    })
  })

  it('rejects any other failure with the server message', async () => {
    globalThis.fetch = vi.fn(async () =>
      reply({ message: 'project: project 4 does not exist or is archived' }, 404),
    ) as unknown as typeof fetch
    const store = useDependencyScanStore()
    await expect(store.listDependants(4, 'example/lib', false)).rejects.toThrow(
      'project 4 does not exist',
    )
  })
})
