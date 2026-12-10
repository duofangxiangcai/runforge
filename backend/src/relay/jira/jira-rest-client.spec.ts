import { PayloadTooLargeException } from '@nestjs/common'
import { MAX_FILE_BYTES } from '../attachment-rules'
import { JiraHttpError, JiraRestClient, isJiraNotFound } from './jira-rest-client'

type Call = { url: string; init: RequestInit }

function fake(responses: Array<{ status?: number; body?: unknown }>) {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const r = responses.shift() ?? { status: 200, body: {} }
    const status = r.status ?? 200
    return new Response(status === 204 ? null : JSON.stringify(r.body ?? {}), { status })
  }) as unknown as typeof fetch
  return {
    calls,
    client: new JiraRestClient('https://x.atlassian.net/', 'Basic SECRET', fetchImpl),
  }
}

describe('JiraRestClient', () => {
  it('search follows nextPageToken across pages', async () => {
    const { client, calls } = fake([
      {
        body: {
          issues: [
            { id: '1', key: 'WB-1', fields: {} },
            { id: '2', key: 'WB-2', fields: {} },
          ],
          nextPageToken: 't2',
        },
      },
      { body: { issues: [{ id: '3', key: 'WB-3', fields: {} }], isLast: true } },
    ])
    const issues = await client.search('project = WB', ['summary'])
    expect(issues.map((i) => i.key)).toEqual(['WB-1', 'WB-2', 'WB-3'])
    expect(calls[0].url).toBe('https://x.atlassian.net/rest/api/3/search/jql')
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      jql: 'project = WB',
      fields: ['summary'],
      maxResults: 100,
    })
    expect(JSON.parse(calls[1].init.body as string).nextPageToken).toBe('t2')
  })

  it('getIssue with changelog sends fields, expand and Authorization', async () => {
    const { client, calls } = fake([{ body: { id: '1', key: 'WB-1', fields: {} } }])
    await client.getIssue('WB-1', { fields: ['summary', 'status'], expandChangelog: true })
    expect(calls[0].url).toBe(
      'https://x.atlassian.net/rest/api/3/issue/WB-1?fields=summary%2Cstatus&expand=changelog',
    )
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Basic SECRET')
  })

  it('404 is JiraHttpError, isJiraNotFound, and the message never holds the auth header', async () => {
    const { client } = fake([{ status: 404, body: { errorMessages: ['nope'] } }])
    const err = await client.getIssue('WB-9').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(JiraHttpError)
    expect(isJiraNotFound(err)).toBe(true)
    expect(isJiraNotFound(new Error('x'))).toBe(false)
    expect((err as Error).message).toContain('GET /rest/api/3/issue/WB-9: 404')
    expect((err as Error).message).not.toContain('SECRET')
  })

  it('addAttachment sends multipart with X-Atlassian-Token: no-check and no JSON content type', async () => {
    const { client, calls } = fake([
      { body: [{ id: '10', filename: 'a.png', size: 1, mimeType: 'image/png', content: 'u' }] },
    ])
    const out = await client.addAttachment('WB-1', {
      fileName: 'a.png',
      size: 1,
      content: new Uint8Array([1]),
      contentType: 'image/png',
    })
    expect(out.id).toBe('10')
    const h = calls[0].init.headers as Record<string, string>
    expect(h['X-Atlassian-Token']).toBe('no-check')
    expect(h['Content-Type']).toBeUndefined()
    expect(calls[0].init.body).toBeInstanceOf(FormData)
  })

  it('comments pages until total is reached', async () => {
    const { client, calls } = fake([
      { body: { comments: [{ id: '1' }, { id: '2' }], total: 3, startAt: 0, maxResults: 2 } },
      { body: { comments: [{ id: '3' }], total: 3, startAt: 2, maxResults: 2 } },
    ])
    expect((await client.comments('WB-1')).map((c) => c.id)).toEqual(['1', '2', '3'])
    expect(calls[1].url).toContain('startAt=2')
    expect(calls[0].url).toContain('orderBy=created')
  })

  it('setAssignee sends accountId or null; doTransition sends the id', async () => {
    const { client, calls } = fake([{ status: 204 }, { status: 204 }])
    await client.setAssignee('WB-1', null)
    await client.doTransition('WB-1', '31')
    expect(calls[0].init.method).toBe('PUT')
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ accountId: null })
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ transition: { id: '31' } })
  })

  it('download returns bytes and content type', async () => {
    const fetchImpl = (async () =>
      new Response(new Uint8Array([7, 8]), {
        headers: { 'content-type': 'image/png' },
      })) as unknown as typeof fetch
    const c = new JiraRestClient('https://x.atlassian.net', 'Basic S', fetchImpl)
    const d = await c.download('https://x.atlassian.net/rest/api/3/attachment/content/10')
    expect(Array.from(d.content)).toEqual([7, 8])
    expect(d.contentType).toBe('image/png')
  })

  it('download refuses a foreign origin', async () => {
    const { client, calls } = fake([])
    await expect(client.download('https://evil.example/x')).rejects.toThrow(/unexpected/)
    expect(calls).toHaveLength(0)
  })

  // Jira answers the content URL with a redirect to its media host. The credential goes to the
  // configured origin only: the redirected request carries no Authorization, whatever its origin.
  describe('download redirects and size', () => {
    function scripted(responses: Response[]) {
      const calls: Call[] = []
      const fetchImpl = (async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        return responses.shift() as Response
      }) as unknown as typeof fetch
      return { calls, client: new JiraRestClient('https://x.atlassian.net', 'Basic S', fetchImpl) }
    }
    const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } })

    it('follows one redirect without the Authorization header', async () => {
      const { client, calls } = scripted([
        redirect('https://api.media.atlassian.com/file/abc/binary?token=t'),
        new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } }),
      ])
      const d = await client.download('/rest/api/3/attachment/content/10')
      expect(Array.from(d.content)).toEqual([1, 2])
      expect(calls[0].url).toBe('https://x.atlassian.net/rest/api/3/attachment/content/10')
      expect(calls[0].init.redirect).toBe('manual')
      expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Basic S')
      expect(calls[1].url).toBe('https://api.media.atlassian.com/file/abc/binary?token=t')
      expect(calls[1].init.redirect).toBe('manual')
      expect(
        (calls[1].init.headers as Record<string, string> | undefined)?.Authorization,
      ).toBeUndefined()
    })

    it('refuses a second redirect', async () => {
      const { client, calls } = scripted([
        redirect('https://media.example/a'),
        redirect('https://media.example/b'),
      ])
      await expect(client.download('/rest/api/3/attachment/content/10')).rejects.toThrow(
        /more than one redirect/,
      )
      expect(calls).toHaveLength(2)
    })

    it('refuses a body over the attachment cap by its content-length', async () => {
      const { client } = scripted([
        new Response(new Uint8Array([1]), {
          headers: { 'content-length': String(MAX_FILE_BYTES + 1) },
        }),
      ])
      await expect(client.download('/rest/api/3/attachment/content/10')).rejects.toBeInstanceOf(
        PayloadTooLargeException,
      )
    })

    // A chunked body names no length: the cap is enforced while reading, and the rest of the body
    // is never pulled, rather than buffering all of it first.
    it('refuses a chunked body over the cap while reading it, and stops reading', async () => {
      const chunk = 1024 * 1024
      const total = MAX_FILE_BYTES / chunk + 5
      let pulled = 0
      let cancelled = false
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled += 1
            controller.enqueue(new Uint8Array(chunk))
            if (pulled === total) controller.close()
          },
          cancel() {
            cancelled = true
          },
        },
        { highWaterMark: 0 },
      )
      const { client } = scripted([new Response(body)])
      await expect(client.download('/rest/api/3/attachment/content/10')).rejects.toBeInstanceOf(
        PayloadTooLargeException,
      )
      expect(pulled).toBeLessThan(total)
      expect(cancelled).toBe(true)
    })

    it('reads a chunked body under the cap in full', async () => {
      const parts = [new Uint8Array([1, 2]), new Uint8Array([3])]
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = parts.shift()
          if (next) controller.enqueue(next)
          else controller.close()
        },
      })
      const { client } = scripted([new Response(body)])
      const d = await client.download('/rest/api/3/attachment/content/10')
      expect(Array.from(d.content)).toEqual([1, 2, 3])
    })
  })
})
