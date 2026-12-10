import { Logger } from '@nestjs/common'
import {
  appendFileSync,
  closeSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { EmbedKind, Embedder } from './embedding'
import { sha256Hex } from '../util/sha256'

// How much of the cache file `load` reads at a time. The file reaches hundreds of MB, past V8's
// maximum string length, so it is never held as one string. Exported for the spec.
export const READ_CHUNK_BYTES = 1 << 20

// A persistent write-through cache in front of a real Embedder. The KbIndex is rebuilt from source on
// every boot, which re-embeds every chunk through the (often slow / remote) model — minutes per restart.
// Since chunk text is stable unless content changes, this keys each vector by sha256(kind + text) and
// persists it to a JSON-lines file, so a restart reuses vectors instead of recomputing them. Opt-in via
// KB_EMBEDDER_CACHE_FILE (see kb.module); absent → the real embedder is used directly, unchanged.
//
// Only `passage` vectors are cached. A query vector is a user's search text: no restart needs it back,
// every distinct search would add a line forever, and KbSearchService keeps its own bounded result
// cache in front of this one. Query lines already in the file are still served: the hashed key does
// not say which kind a line holds.
//
// Safety: content edits change the hash → automatic miss → re-embed (stale lines just linger unread);
// and an unusable vector (see `usable`) is admitted by neither the write nor the load path, so neither
// a transient timeout nor a hand-edited/half-written/stale-model cache file can freeze a bad vector
// into every future run.
export class CachingEmbedder implements Embedder {
  private readonly logger = new Logger(CachingEmbedder.name)
  private readonly cache = new Map<string, number[]>()
  // Whether the most recently completed embed was served from cache. A cache hit is NEVER degraded:
  // only a usable vector is ever admitted to the map, so a hit replays a call that succeeded — while
  // the inner embedder's own flag may still be `true` from some earlier failure it is not being asked
  // about. That claim holds only because BOTH doors are guarded: `embed` refuses to store a zero
  // vector, and `load` refuses to read one back in (the file is not ours — it survives restarts,
  // model swaps and crashes).
  private servedFromCache = false

  constructor(
    private readonly inner: Embedder,
    private readonly filePath: string,
  ) {
    this.load()
  }

  get dimension(): number {
    return this.inner.dimension
  }

  // Pass-through decorator: the degradation belongs to the inner embedder, so it must not be lost at
  // this seam (KB_EMBEDDER_CACHE_FILE would otherwise silently disable the whole §6.1 signal).
  lastEmbedDegraded(): boolean {
    return this.servedFromCache ? false : this.inner.lastEmbedDegraded?.() === true
  }

  // What may be served as a cache hit. The write path's zero guard is not enough on its own: the file
  // outlives the process, so a line can arrive from a crash mid-append, from an older build, or from
  // a run against a differently-sized model. Serving one of those back is silent — `lastEmbedDegraded`
  // would say `false` while hybrid search quietly collapses to lexical-only (a zero vector) or the
  // store rejects the width, which is precisely the §6.1 lie this class must not tell.
  //   - width must equal the inner embedder's dimension (a model swap invalidates every old line);
  //   - every element must be a finite number (JSON happily carries `null` / strings / NaN-producing
  //     values that would poison cosine similarity downstream);
  //   - at least one element must be non-zero (the embedder's documented failure sentinel).
  // A rejected line is simply not loaded: the key misses and the text is re-embedded.
  private usable(v: unknown): v is number[] {
    return (
      Array.isArray(v) &&
      v.length === this.dimension &&
      v.every((x) => typeof x === 'number' && Number.isFinite(x)) &&
      v.some((x) => x !== 0)
    )
  }

  // A missing file is the first run and stays silent. Any other failure is logged and boot continues
  // with whatever loaded: a cache must never fail startup.
  private load(): void {
    let rows: number
    try {
      rows = this.readFile()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(
          `could not read embedding cache ${this.filePath} (${(e as Error).message}); continuing with ${this.cache.size} vectors`,
        )
      }
      return
    }
    // Every row that did not end up as its own map entry (a duplicate key from two concurrent misses
    // or a second writer, a corrupt line, an unusable vector) would otherwise be re-read on every boot.
    if (rows > this.cache.size) {
      this.compact(rows)
    }
  }

  // Admits every usable line and returns how many non-blank lines the file held. Splitting on '\n'
  // after a StringDecoder keeps a multi-byte character that straddles two chunks intact.
  private readFile(): number {
    let rows = 0
    const admit = (line: string): void => {
      const trimmed = line.trim()
      if (!trimmed) {
        return
      }
      rows++
      try {
        const row = JSON.parse(trimmed) as { h?: unknown; v?: unknown }
        if (typeof row.h === 'string' && this.usable(row.v)) {
          this.cache.set(row.h, row.v)
        }
      } catch {
        // Skip a corrupt line (e.g. a half-written tail from a crash) rather than failing startup.
      }
    }
    const fd = openSync(this.filePath, 'r')
    try {
      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES)
      const decoder = new StringDecoder('utf8')
      let tail = ''
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null)
        if (n === 0) {
          break
        }
        const lines = (tail + decoder.write(buf.subarray(0, n))).split('\n')
        tail = lines.pop() ?? ''
        lines.forEach(admit)
      }
      admit(tail + decoder.end())
      return rows
    } finally {
      closeSync(fd)
    }
  }

  // Rewrites the file with one line per map entry, through a temp file and an atomic rename so a crash
  // leaves either the old file or the new one. A line another process appends between our read and the
  // rename is lost, which costs one re-embed. A failure leaves the old file in place.
  private compact(rows: number): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`
    try {
      const fd = openSync(tmp, 'w')
      try {
        for (const [h, v] of this.cache) {
          writeSync(fd, `${JSON.stringify({ h, v })}\n`)
        }
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, this.filePath)
      this.logger.log(
        `compacted embedding cache ${this.filePath}: ${rows} lines to ${this.cache.size}`,
      )
    } catch (e) {
      this.logger.warn(
        `could not compact embedding cache ${this.filePath} (${(e as Error).message})`,
      )
      try {
        rmSync(tmp, { force: true })
      } catch {
        // A stray temp file is harmless; failing startup over it is not.
      }
    }
  }

  async embed(text: string, kind: EmbedKind): Promise<number[]> {
    const key = sha256Hex(`${kind}\0${text}`)
    const hit = this.cache.get(key)
    if (hit) {
      this.servedFromCache = true
      return hit
    }
    const vec = await this.inner.embed(text, kind)
    this.servedFromCache = false
    // Same gate on both doors, so "what is in the map is usable" is one rule, not two that can drift.
    // A query is passed through uncached (see the header).
    if (kind === 'passage' && this.usable(vec)) {
      this.cache.set(key, vec)
      try {
        appendFileSync(this.filePath, `${JSON.stringify({ h: key, v: vec })}\n`)
      } catch {
        // A persist failure only costs a recompute next run — never let it break an embed.
      }
    }
    return vec
  }
}
