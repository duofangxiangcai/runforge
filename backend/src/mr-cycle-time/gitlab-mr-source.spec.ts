import { readMergedMrs } from './gitlab-mr-source'

const SINCE = '2026-03-25T00:00:00Z'

// Fake GitLab: records the URLs + tokens it was called with; answers the group MR list with one page.
function fakeGitLab(opts: {
  urls?: string[]
  tokens?: string[]
  pages?: unknown[][]
}): typeof fetch {
  const pages = opts.pages ?? [
    [
      { created_at: '2026-05-25T08:00:00Z', merged_at: '2026-05-27T08:00:00Z' },
      { created_at: '2026-05-25T08:00:00Z', merged_at: '2026-05-26T20:00:00Z' },
    ],
  ]
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    opts.urls?.push(url)
    opts.tokens?.push(init?.headers?.['PRIVATE-TOKEN'] ?? '')
    const page = Number(new URL(url).searchParams.get('page'))
    const body = pages[page - 1] ?? []
    return { ok: true, status: 200, json: async () => body }
  }) as unknown as typeof fetch
}

describe('readMergedMrs', () => {
  it('builds the group MR URL with scope/state/updated_after/order and maps created/merged', async () => {
    const urls: string[] = []
    const tokens: string[] = []
    const mrs = await readMergedMrs(
      fakeGitLab({ urls, tokens }),
      'http://gl.test',
      'glpat-x',
      'example',
      'all',
      SINCE,
    )
    expect(mrs).toEqual([
      { createdAt: '2026-05-25T08:00:00Z', mergedAt: '2026-05-27T08:00:00Z' },
      { createdAt: '2026-05-25T08:00:00Z', mergedAt: '2026-05-26T20:00:00Z' },
    ])
    const u = urls[0]
    expect(u).toContain('/api/v4/groups/example/merge_requests')
    expect(u).toContain('scope=all')
    expect(u).toContain('state=merged')
    expect(u).toContain('updated_after=' + encodeURIComponent(SINCE))
    expect(u).toContain('order_by=updated_at')
    expect(u).toContain('sort=desc')
    expect(tokens[0]).toBe('glpat-x')
  })

  it('passes scope=assigned_to_me for a developer read', async () => {
    const urls: string[] = []
    await readMergedMrs(
      fakeGitLab({ urls }),
      'http://gl.test',
      'glpat-dev',
      'example',
      'assigned_to_me',
      SINCE,
    )
    expect(urls[0]).toContain('scope=assigned_to_me')
  })

  it('throws when the read fails (so the service can degrade)', async () => {
    const f = (async () => ({
      ok: false,
      status: 401,
      json: async () => ({}),
    })) as unknown as typeof fetch
    await expect(
      readMergedMrs(f, 'http://gl.test', 'bad', 'example', 'all', SINCE),
    ).rejects.toThrow()
  })
})
