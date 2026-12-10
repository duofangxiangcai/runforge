import { Logger } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CachingEmbedder, READ_CHUNK_BYTES } from './caching-embedder'
import type { EmbedKind, Embedder } from './embedding'

class CountingEmbedder implements Embedder {
  calls = 0
  degraded = false
  constructor(private readonly vec: number[]) {}
  get dimension(): number {
    return this.vec.length
  }
  async embed(_text: string, _kind: EmbedKind): Promise<number[]> {
    this.calls++
    return this.vec
  }
  lastEmbedDegraded(): boolean {
    return this.degraded
  }
}

const keyOf = (text: string, kind: EmbedKind): string =>
  createHash('sha256').update(`${kind}\0${text}`).digest('hex')

describe('CachingEmbedder', () => {
  let dir: string
  let file: string
  let warn: jest.SpyInstance
  let log: jest.SpyInstance

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kbcache-'))
    file = join(dir, 'cache.jsonl')
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('embeds on a miss, then serves repeats from cache (inner called once)', async () => {
    const inner = new CountingEmbedder([0.1, 0.2, 0.3])
    const embedder = new CachingEmbedder(inner, file)

    expect(await embedder.embed('hello', 'passage')).toEqual([0.1, 0.2, 0.3])
    expect(await embedder.embed('hello', 'passage')).toEqual([0.1, 0.2, 0.3])
    expect(inner.calls).toBe(1)
  })

  it('persists across a restart — a fresh instance loads from file without re-embedding', async () => {
    const first = new CountingEmbedder([0.4, 0.5])
    await new CachingEmbedder(first, file).embed('x', 'passage')
    expect(first.calls).toBe(1)

    const second = new CountingEmbedder([9, 9])
    const reloaded = new CachingEmbedder(second, file)
    expect(await reloaded.embed('x', 'passage')).toEqual([0.4, 0.5])
    expect(second.calls).toBe(0)
  })

  // Every distinct user search would otherwise add a ~20 KB line to the file, forever.
  it('passes a query through uncached and never writes it to the file', async () => {
    const inner = new CountingEmbedder([0.4, 0.5])
    const embedder = new CachingEmbedder(inner, file)

    await embedder.embed('what is x', 'query')
    await embedder.embed('what is x', 'query')
    expect(inner.calls).toBe(2)
    expect(existsSync(file)).toBe(false)
  })

  it('never caches a zero vector (the embedder failure sentinel)', async () => {
    const inner = new CountingEmbedder([0, 0, 0])
    const embedder = new CachingEmbedder(inner, file)

    await embedder.embed('x', 'passage')
    await embedder.embed('x', 'passage')
    expect(inner.calls).toBe(2)
  })

  it('keys query and passage separately (same text, different prefix space)', async () => {
    const inner = new CountingEmbedder([1, 2])
    const embedder = new CachingEmbedder(inner, file)

    await embedder.embed('same text', 'passage')
    await embedder.embed('same text', 'query')
    expect(inner.calls).toBe(2)
  })

  it('starts clean, and silently, when no cache file exists yet', async () => {
    const inner = new CountingEmbedder([7])
    const embedder = new CachingEmbedder(inner, join(dir, 'does-not-exist.jsonl'))
    expect(await embedder.embed('x', 'query')).toEqual([7])
    expect(warn).not.toHaveBeenCalled()
  })

  it('logs a read error other than a missing file, and still embeds', async () => {
    const inner = new CountingEmbedder([7])
    const embedder = new CachingEmbedder(inner, dir) // a directory: open succeeds, read fails EISDIR

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain(dir)
    expect(warn.mock.calls[0][0]).toContain('EISDIR')
    expect(await embedder.embed('x', 'passage')).toEqual([7])
  })

  // This decorator sits between KbSearchService and the real TeiEmbedder whenever
  // KB_EMBEDDER_CACHE_FILE is set. Swallowing the degraded signal here would silently switch off the
  // whole design §6.1 guarantee for exactly the deployments that enable the cache.
  describe('degraded signal', () => {
    it('passes the inner embedder’s degradation through on a miss', async () => {
      const inner = new CountingEmbedder([0.1])
      const embedder = new CachingEmbedder(inner, file)

      await embedder.embed('x', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(false)

      inner.degraded = true
      await embedder.embed('y', 'query')
      expect(embedder.lastEmbedDegraded()).toBe(true)
    })

    it('never calls a cache hit degraded — it replays a vector that was written successfully', async () => {
      const inner = new CountingEmbedder([0.1])
      const embedder = new CachingEmbedder(inner, file)

      await embedder.embed('x', 'passage')
      // The inner embedder breaks afterwards; the cached vector is still a good one and the search
      // that consumes it is still trustworthy.
      inner.degraded = true
      expect(await embedder.embed('x', 'passage')).toEqual([0.1])
      expect(inner.calls).toBe(1)
      expect(embedder.lastEmbedDegraded()).toBe(false)
    })
  })

  // The claim above ("a hit replays a call that succeeded") is only true if the LOAD path is guarded
  // as well as the write path. The file outlives the process — a crash mid-append, an older build, a
  // hand edit, a model swap. Serving one of those back is silent: `lastEmbedDegraded()` says `false`
  // while hybrid search has quietly collapsed to lexical-only (design 2026-08-04 §6.1).
  describe('what the load path will admit from the file', () => {
    const write = (rows: unknown[]): void =>
      writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')

    it('refuses a zero vector on the file, and re-embeds instead of serving it', async () => {
      write([{ h: keyOf('x', 'query'), v: [0, 0, 0] }])
      const inner = new CountingEmbedder([0.1, 0.2, 0.3])
      const embedder = new CachingEmbedder(inner, file)

      expect(await embedder.embed('x', 'query')).toEqual([0.1, 0.2, 0.3])
      expect(inner.calls).toBe(1)
      expect(embedder.lastEmbedDegraded()).toBe(false)
    })

    // The dangerous composition the review reproduced: a zero vector on file + a dead inner embedder.
    // If the file line were admitted, the search behind it would run lexical-only and report itself
    // trustworthy, because a cache hit never consults the inner flag.
    it('does not launder a dead embedder into a healthy-looking cache hit', async () => {
      write([{ h: keyOf('x', 'query'), v: [0, 0, 0] }])
      const inner = new CountingEmbedder([0, 0, 0])
      inner.degraded = true
      const embedder = new CachingEmbedder(inner, file)

      expect(await embedder.embed('x', 'query')).toEqual([0, 0, 0])
      expect(embedder.lastEmbedDegraded()).toBe(true)
    })

    it('refuses a vector whose width no longer matches the model', async () => {
      write([{ h: keyOf('x', 'query'), v: [0.1, 0.2] }])
      const inner = new CountingEmbedder([0.1, 0.2, 0.3]) // dimension 3 now, the file holds a 2
      const embedder = new CachingEmbedder(inner, file)

      expect(await embedder.embed('x', 'query')).toEqual([0.1, 0.2, 0.3])
      expect(inner.calls).toBe(1)
    })

    it('refuses non-numeric elements JSON is happy to carry', async () => {
      write([{ h: keyOf('x', 'query'), v: [0.1, null, 0.3] }])
      const inner = new CountingEmbedder([0.1, 0.2, 0.3])
      const embedder = new CachingEmbedder(inner, file)

      // A `null` would become NaN in cosine similarity and poison every comparison silently.
      expect(await embedder.embed('x', 'query')).toEqual([0.1, 0.2, 0.3])
      expect(inner.calls).toBe(1)
    })

    it('still admits a good line sitting next to a rejected one', async () => {
      write([
        { h: keyOf('bad', 'query'), v: [0, 0, 0] },
        { h: keyOf('good', 'query'), v: [0.7, 0.8, 0.9] },
      ])
      const inner = new CountingEmbedder([0.1, 0.2, 0.3])
      const embedder = new CachingEmbedder(inner, file)

      expect(await embedder.embed('good', 'query')).toEqual([0.7, 0.8, 0.9])
      expect(inner.calls).toBe(0)
    })
  })

  // The live file outgrew V8's maximum string length, so it is read in chunks and no line may be lost
  // or mangled where one chunk ends and the next begins.
  describe('reading the file in chunks', () => {
    // Writes `lines` after one usable padding line sized so that byte `at` of the first line is the
    // first byte of the second read chunk.
    const straddle = (lines: string[], at: number): void => {
      const head = '{"h":"pad","v":[0.1,0.2,0.3],"x":"'
      const tail = '"}\n'
      const pad = 'a'.repeat(READ_CHUNK_BYTES - at - head.length - tail.length)
      writeFileSync(file, `${head}${pad}${tail}${lines.join('\n')}\n`)
    }

    it('loads the line split by a chunk boundary and the lines after it', async () => {
      straddle(
        [
          JSON.stringify({ h: keyOf('split', 'passage'), v: [0.4, 0.5, 0.6] }),
          JSON.stringify({ h: keyOf('after', 'passage'), v: [0.7, 0.8, 0.9] }),
        ],
        20,
      )
      const inner = new CountingEmbedder([1, 1, 1])
      const embedder = new CachingEmbedder(inner, file)

      expect(await embedder.embed('split', 'passage')).toEqual([0.4, 0.5, 0.6])
      expect(await embedder.embed('after', 'passage')).toEqual([0.7, 0.8, 0.9])
      expect(inner.calls).toBe(0)
    })

    // The key is only ever hex in practice, so the compacted file is where a mangled character shows;
    // the corrupt line is there to trigger that rewrite.
    it('keeps a multi-byte character intact when a chunk boundary splits it', () => {
      const line = JSON.stringify({ h: 'Ωmega', v: [0.4, 0.5, 0.6] })
      straddle([line, 'not json'], '{"h":"'.length + 1) // the boundary falls between the bytes of Ω
      new CachingEmbedder(new CountingEmbedder([1, 1, 1]), file)

      expect(readFileSync(file, 'utf8').split('\n')).toContain(line)
    })
  })

  // Duplicate keys appear when two misses on the same text race, or two processes share the file.
  describe('compaction on load', () => {
    const row = (text: string, v: unknown): string =>
      JSON.stringify({ h: keyOf(text, 'passage'), v })

    it('rewrites a file holding duplicates and rejected lines with one line per usable key', async () => {
      const good = row('good', [0.1, 0.2, 0.3])
      writeFileSync(file, [good, good, 'not json', row('zero', [0, 0, 0])].join('\n') + '\n')
      const inner = new CountingEmbedder([1, 1, 1])
      const embedder = new CachingEmbedder(inner, file)

      expect(readFileSync(file, 'utf8')).toBe(`${good}\n`)
      expect(await embedder.embed('good', 'passage')).toEqual([0.1, 0.2, 0.3])
      expect(inner.calls).toBe(0)
    })

    it('leaves a file with one usable line per key untouched', () => {
      // The extra field would not survive a rewrite.
      const content = `${JSON.stringify({ h: keyOf('a', 'passage'), v: [0.1, 0.2, 0.3], x: 1 })}\n`
      writeFileSync(file, content)
      new CachingEmbedder(new CountingEmbedder([1, 1, 1]), file)

      expect(readFileSync(file, 'utf8')).toBe(content)
      expect(log).not.toHaveBeenCalled()
    })

    it('logs a failed rewrite, keeps the old file and the loaded vectors', async () => {
      const good = row('good', [0.1, 0.2, 0.3])
      const content = [good, good].join('\n') + '\n'
      writeFileSync(file, content)
      mkdirSync(`${file}.${process.pid}.tmp`) // the temp path cannot be opened as a file
      const inner = new CountingEmbedder([1, 1, 1])
      const embedder = new CachingEmbedder(inner, file)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('could not compact')
      expect(readFileSync(file, 'utf8')).toBe(content)
      expect(await embedder.embed('good', 'passage')).toEqual([0.1, 0.2, 0.3])
      expect(inner.calls).toBe(0)
    })
  })
})
