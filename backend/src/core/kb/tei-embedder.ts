import { Logger } from '@nestjs/common'
import type { EmbedKind, Embedder } from './embedding'

// intfloat/multilingual-e5-large's output size (design 2026-07-14 §2.3) — used only for the
// failure-path zero vector below, so a mismatched length never reaches cosineSimilarity's dot-product
// loop (a real vector on one side + an empty array on the other would silently sum to NaN, not 0).
// Update this if the deployed model ever changes.
const DIMENSION = 1024
// Default per-request budget. Generous enough for a healthy TEI (~100-400ms), but a shared/oversubscribed
// host can push a single embed past this — so it is overridable via the constructor (wired from
// KB_EMBEDDER_TIMEOUT_MS in kb.module). Too low silently degrades to a zero vector (lexical-only ranking).
const TEI_EMBED_TIMEOUT_MS = 5000

// HTTP-backed real embedder (design 2026-07-14 §2.1/§2.3) — calls a self-hosted HuggingFace
// text-embeddings-inference (TEI) server. On any failure (network, timeout, non-2xx) it returns a
// zero vector rather than throwing: cosineSimilarity already returns 0 against a zero vector, so a
// TEI outage degrades hybridSearch to lexical-only ranking with no special-casing anywhere else.
export class TeiEmbedder implements Embedder {
  private readonly logger = new Logger(TeiEmbedder.name)
  // Whether the most recently COMPLETED embed took the zero-vector path. Deliberately written when a
  // call returns rather than when one starts: resetting at entry would let a newly started embed
  // report "healthy" while a degraded vector from the previous call is still being consumed, and
  // under-reporting is the one direction that matters here (design §6.1).
  private degraded = false

  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number = TEI_EMBED_TIMEOUT_MS,
  ) {}

  get dimension(): number {
    return DIMENSION
  }

  // See Embedder.lastEmbedDegraded — a `true` here is what turns a silent lexical-only fallback into
  // an explicit `degraded: { reason: 'embedder-unavailable' }` on the search result.
  lastEmbedDegraded(): boolean {
    return this.degraded
  }

  private fail(zero: number[]): number[] {
    this.degraded = true
    return zero
  }

  async embed(text: string, kind: EmbedKind): Promise<number[]> {
    const zero = new Array(DIMENSION).fill(0)
    try {
      const res = await fetch(`${this.baseUrl}/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // multilingual-e5 requires the 'query: ' / 'passage: ' instruction prefix on every input.
        body: JSON.stringify({ inputs: `${kind}: ${text}` }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) {
        if (res.status === 413) {
          // A 413 is deterministic (input over TEI's 512-token limit), not a transient outage — if
          // this fires, chunking.ts's boundChunkSize let something oversized through and this chunk
          // is about to get a permanently zero embedding. Log distinctly so a recurrence is visible
          // instead of silently re-poisoning the corpus (2026-07-17 zero-norm repair). Still degrades
          // to a zero vector like any other non-2xx — this class never throws.
          this.logger.error(
            `TEI 413 (oversized input, ${text.length} chars) — chunking budget was insufficient`,
          )
        }
        return this.fail(zero)
      }
      const body = (await res.json()) as number[][]
      const vec = body[0]
      if (!Array.isArray(vec) || vec.length !== DIMENSION) {
        return this.fail(zero)
      }
      this.degraded = false
      return vec
    } catch {
      return this.fail(zero)
    }
  }
}
