import { readCommitTags } from './gitlab-commit-source'

// A fetch fake that routes the group-projects list and per-project commit lists. `requests` records the
// URLs hit so the test can assert the token header and the `since` window were passed through.
function fakeGitLab(
  projects: { id: number }[],
  commitsByProject: Record<number, unknown[]>,
  requests: string[] = [],
): typeof fetch {
  return (async (url: string) => {
    requests.push(url)
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    if (url.includes('/groups/')) {
      // page 1 returns all projects; the reader stops because it's a short page
      return ok(url.includes('page=1') ? projects : [])
    }
    const m = url.match(/\/projects\/(\d+)\/repository\/commits/)
    if (m) {
      const pid = Number(m[1])
      return ok(url.includes('page=1') ? (commitsByProject[pid] ?? []) : [])
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }) as unknown as typeof fetch
}

const tagged = (id: string, email: string, name: string) => ({
  id,
  author_email: email,
  author_name: name,
  message: `feat: thing\n\nAI-Contribution: ai-reviewed`,
})
const untagged = (id: string, email: string, name: string) => ({
  id,
  author_email: email,
  author_name: name,
  message: `fix: thing without a trailer`,
})

describe('readCommitTags', () => {
  it('enumerates group projects, lists commits, and classifies by the AI-Contribution trailer', async () => {
    const requests: string[] = []
    const f = fakeGitLab(
      [{ id: 11 }, { id: 22 }],
      {
        11: [
          tagged('a', 'wang@cn.example.com', 'L. Wang'),
          untagged('b', 'wang@cn.example.com', 'L. Wang'),
        ],
        22: [tagged('c', 'becker@de.example.com', 'M. Becker')],
      },
      requests,
    )

    const { commits: out, skipped } = await readCommitTags(
      f,
      'http://gl.test',
      'glpat-x',
      'example',
      '2026-03-01T00:00:00Z',
    )

    expect(out).toHaveLength(3)
    expect(skipped).toEqual([])
    expect(out.filter((c) => c.tagged)).toHaveLength(2)
    // the trailer's value flows through too (KPI #1 reads it; tagged ⇔ contribution defined)
    expect(out.filter((c) => c.contribution === 'ai-reviewed')).toHaveLength(2)
    expect(out.find((c) => !c.tagged)?.contribution).toBeUndefined()
    // token + since window flow through to the API calls
    expect(requests.every((u) => u.startsWith('http://gl.test/api/v4'))).toBe(true)
    expect(requests.some((u) => u.includes('since=2026-03-01'))).toBe(true)
  })

  it('de-duplicates commits by id across projects', async () => {
    const f = fakeGitLab([{ id: 1 }, { id: 2 }], {
      1: [tagged('dup', 'a@x', 'A')],
      2: [tagged('dup', 'a@x', 'A')],
    })
    const out = await readCommitTags(f, 'http://gl.test', 't', 'example', '2026-01-01T00:00:00Z')
    expect(out.commits).toHaveLength(1)
  })

  it('throws when GitLab returns a non-2xx', async () => {
    const f = (async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
    })) as unknown as typeof fetch
    await expect(
      readCommitTags(f, 'http://gl.test', 'bad', 'example', '2026-01-01T00:00:00Z'),
    ).rejects.toThrow('401')
  })

  it('skips a project whose commit listing 404s (empty repo / no access) and counts the rest', async () => {
    // An empty repo answers /repository/commits with 404; one such project must not sink the whole read.
    const f = (async (url: string) => {
      const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b })
      if (url.includes('/groups/')) return ok(url.includes('page=1') ? [{ id: 1 }, { id: 2 }] : [])
      if (url.includes('/projects/1/repository/commits'))
        return ok(url.includes('page=1') ? [tagged('a', 'a@x', 'A')] : [])
      if (url.includes('/projects/2/repository/commits'))
        return { ok: false, status: 404, json: async () => ({ message: '404 Project Not Found' }) }
      return { ok: false, status: 404, json: async () => ({}) }
    }) as unknown as typeof fetch

    const out = await readCommitTags(f, 'http://gl.test', 't', 'example', '2026-01-01T00:00:00Z')
    expect(out.commits).toHaveLength(1)
    expect(out.commits[0].tagged).toBe(true)
    // 404 is the empty repository, a real zero — not a failed read.
    expect(out.skipped).toEqual([])
  })

  it('reports a project whose commit listing failed rather than counting it as zero commits', async () => {
    // The defect this distinction exists for: a 500 (or a rejected token, or a proxy answering
    // HTML) used to `continue` exactly like the 404 above, so the project left the denominator and
    // the caller was handed a tag rate measured over the projects that happened to answer.
    const f = (async (url: string) => {
      const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b })
      if (url.includes('/groups/')) return ok(url.includes('page=1') ? [{ id: 1 }, { id: 2 }] : [])
      if (url.includes('/projects/1/repository/commits'))
        return ok(url.includes('page=1') ? [tagged('a', 'a@x', 'A')] : [])
      return { ok: false, status: 500, json: async () => ({}) }
    }) as unknown as typeof fetch

    const out = await readCommitTags(f, 'http://gl.test', 't', 'example', '2026-01-01T00:00:00Z')
    expect(out.commits).toHaveLength(1)
    expect(out.skipped).toEqual([2])
  })

  it('still throws when the group enumeration itself fails (misconfigured group / bad token)', async () => {
    const f = (async (url: string) => {
      if (url.includes('/groups/')) return { ok: false, status: 404, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => [] }
    }) as unknown as typeof fetch
    await expect(
      readCommitTags(f, 'http://gl.test', 't', 'wrong-group', '2026-01-01T00:00:00Z'),
    ).rejects.toThrow('404')
  })
})
