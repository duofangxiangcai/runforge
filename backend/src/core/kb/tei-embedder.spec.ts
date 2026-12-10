import { TeiEmbedder } from './tei-embedder'

describe('TeiEmbedder', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('POSTs the e5 query-prefixed { inputs } to {baseUrl}/embed and returns the first vector', async () => {
    const vector = new Array(1024).fill(0).map((_, i) => i / 1024)
    let captured: { url: string; body: string } | undefined
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      captured = { url, body: init?.body as string }
      return new Response(JSON.stringify([vector]), { status: 200 })
    }) as unknown as typeof fetch

    const embedder = new TeiEmbedder('http://203.0.113.10:8082')
    const v = await embedder.embed('how is SEPA exported?', 'query')

    expect(v).toEqual(vector)
    expect(captured?.url).toBe('http://203.0.113.10:8082/embed')
    expect(JSON.parse(captured!.body)).toEqual({ inputs: 'query: how is SEPA exported?' })
  })

  it('prefixes indexed passages with the e5 passage instruction', async () => {
    let captured: string | undefined
    global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
      captured = init?.body as string
      return new Response(JSON.stringify([new Array(1024).fill(0)]), { status: 200 })
    }) as unknown as typeof fetch

    await new TeiEmbedder('http://203.0.113.10:8082').embed('SLA policy overview', 'passage')

    expect(JSON.parse(captured!)).toEqual({ inputs: 'passage: SLA policy overview' })
  })

  it('returns a dimension-matched zero vector on a non-2xx response (never throws)', async () => {
    global.fetch = jest.fn(async () => new Response('', { status: 503 })) as unknown as typeof fetch
    const embedder = new TeiEmbedder('http://203.0.113.10:8082')
    const v = await embedder.embed('x', 'query')
    expect(v).toHaveLength(1024)
    expect(v.every((x) => x === 0)).toBe(true)
  })

  it('returns a dimension-matched zero vector on a network error (never throws)', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const embedder = new TeiEmbedder('http://203.0.113.10:8082')
    const v = await embedder.embed('x', 'query')
    expect(v).toHaveLength(1024)
    expect(v.every((x) => x === 0)).toBe(true)
  })

  it('returns a dimension-matched zero vector when a 200 response carries a wrong-length vector', async () => {
    global.fetch = jest.fn(
      async () => new Response(JSON.stringify([[0.1, 0.2, 0.3]]), { status: 200 }),
    ) as unknown as typeof fetch
    const embedder = new TeiEmbedder('http://203.0.113.10:8082')
    const v = await embedder.embed('x', 'query')
    expect(v).toHaveLength(1024)
    expect(v.every((x) => x === 0)).toBe(true)
  })

  it('aborts a slow request after the configured timeout and returns a zero vector', async () => {
    // fetch never resolves on its own; it only settles when the AbortController fires. A short
    // configured timeout must therefore drive the abort → the zero-vector degradation path.
    global.fetch = jest.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    ) as unknown as typeof fetch

    const embedder = new TeiEmbedder('http://203.0.113.10:8082', 10)
    const v = await embedder.embed('x', 'query')

    expect(v).toHaveLength(1024)
    expect(v.every((x) => x === 0)).toBe(true)
  })

  // The zero vector degrades hybrid search to lexical-only ranking with no error anywhere — which is
  // exactly the silent degradation design 2026-08-04 §6.1 names as the worst failure mode for an
  // unattended harness. This flag is what lets KbSearchService say so out loud.
  describe('lastEmbedDegraded', () => {
    const ok = () => new Response(JSON.stringify([new Array(1024).fill(0.5)]), { status: 200 })

    it('is false before anything has been embedded', () => {
      expect(new TeiEmbedder('http://tei').lastEmbedDegraded()).toBe(false)
    })

    it('is false after a healthy embed', async () => {
      global.fetch = jest.fn(async () => ok()) as unknown as typeof fetch
      const embedder = new TeiEmbedder('http://tei')
      await embedder.embed('x', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(false)
    })

    it.each([
      ['a non-2xx response', async () => new Response('', { status: 503 })],
      [
        'a network error',
        async () => {
          throw new Error('ECONNREFUSED')
        },
      ],
      [
        'a wrong-length vector in a 200 body',
        async () => new Response(JSON.stringify([[0.1, 0.2]]), { status: 200 }),
      ],
    ])('is true after %s', async (_label, impl) => {
      global.fetch = jest.fn(impl) as unknown as typeof fetch
      const embedder = new TeiEmbedder('http://tei')
      await embedder.embed('x', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(true)
    })

    it('clears once TEI recovers — a past outage must not pin every later search as untrustworthy', async () => {
      let broken = true
      global.fetch = jest.fn(async () =>
        broken ? new Response('', { status: 503 }) : ok(),
      ) as unknown as typeof fetch
      const embedder = new TeiEmbedder('http://tei')

      await embedder.embed('x', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(true)
      broken = false
      await embedder.embed('x', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(false)
    })
  })
})
