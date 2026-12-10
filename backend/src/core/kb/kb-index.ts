import type { KbChunk, KbDocument } from './kb-shape'

// The local index — the in-memory mock of Postgres + pgvector (one store: lexical tokens + vectors).
// It owns the read-mostly-correctness NFR (DESIGN-0014-C §Non-functional):
//
//  - **Transactional upsert**: a document's whole chunk set is swapped in **one** assignment of a
//    fresh immutable `KbDocument`. A concurrent reader holds either the prior object or the new one,
//    never a half-updated document (the MVCC analogue — no torn reads).
//  - **Skip-unchanged**: an upsert whose `contentHash` matches the stored live version is a no-op and
//    does **not** bump the index version (so the result cache stays warm).
//  - **Tombstone**: a delete keeps the row but clears chunks and flags it, so it contributes no hits
//    and a later re-create resurrects cleanly — never left chunkless mid-update.
//  - **Versioned + "as of"**: every mutating change bumps a monotonic `indexVersion`; `asOf` is the
//    max `ingestedAt`. Both ride on every search result (eventual-consistency contract + cache key).

export type UpsertOutcome = 'created' | 'updated' | 'skipped'
export type TombstoneOutcome = 'tombstoned' | 'already-tombstoned' | 'absent'

// An immutable read view over the live (non-tombstoned) index, captured at one version. Readers run
// hybrid search against this without blocking the writer.
export interface IndexSnapshot {
  version: number
  asOf: string
  chunks: { chunk: KbChunk; document: KbDocument }[]
}

export class KbIndex {
  private readonly docs = new Map<string, KbDocument>()
  private version = 0

  // Replace (or create) a document's chunk set atomically. Returns whether anything changed; an
  // unchanged live document is skipped without bumping the version.
  upsert(doc: KbDocument): UpsertOutcome {
    const existing = this.docs.get(doc.id)
    if (existing && !existing.tombstoned && existing.contentHash === doc.contentHash) {
      return 'skipped'
    }
    // One assignment of a frozen object — a reader sees the old reference or this one, never partial.
    this.docs.set(doc.id, Object.freeze({ ...doc, tombstoned: false }))
    this.version++
    return existing && !existing.tombstoned ? 'updated' : 'created'
  }

  // Soft-delete: keep the row, clear chunks, flag tombstoned. Idempotent.
  tombstone(id: string, ingestedAt: string): TombstoneOutcome {
    const existing = this.docs.get(id)
    if (!existing) {
      return 'absent'
    }
    if (existing.tombstoned) {
      return 'already-tombstoned'
    }
    this.docs.set(id, Object.freeze({ ...existing, tombstoned: true, chunks: [], ingestedAt }))
    this.version++
    return 'tombstoned'
  }

  get(id: string): KbDocument | undefined {
    return this.docs.get(id)
  }

  // Every live (non-tombstoned) document — the browse/getDocument read path (DESIGN-0003). Tombstoned
  // rows are excluded, mirroring `snapshot()`, so the reader never lists a deleted document.
  liveDocuments(): KbDocument[] {
    return [...this.docs.values()].filter((doc) => !doc.tombstoned)
  }

  // Same population as `liveDocuments()`, counted without building the array — see KbStore. The
  // only count this class offers, on purpose: it used to sit next to a `documentCount` getter that
  // returned `docs.size`, i.e. live PLUS tombstoned. Nothing called it, and a second, similarly
  // named count whose difference from this one is a tombstone is the shape the `index-empty` signal
  // (design 2026-08-04 §6.1) fails silently on — a wiped corpus still reports itself as populated.
  get liveDocumentCount(): number {
    let n = 0
    for (const doc of this.docs.values()) {
      if (!doc.tombstoned) {
        n++
      }
    }
    return n
  }

  get indexVersion(): number {
    return this.version
  }

  // Max ingestedAt across all rows (live + tombstoned — a tombstone advances index freshness too).
  asOf(): string {
    let max = ''
    for (const doc of this.docs.values()) {
      if (doc.ingestedAt > max) {
        max = doc.ingestedAt
      }
    }
    return max
  }

  // Immutable snapshot of every live chunk + its document, at the current version. Tombstoned
  // documents are excluded, so search can never return a deleted document.
  snapshot(): IndexSnapshot {
    const chunks: { chunk: KbChunk; document: KbDocument }[] = []
    for (const doc of this.docs.values()) {
      if (doc.tombstoned) {
        continue
      }
      for (const chunk of doc.chunks) {
        chunks.push({ chunk, document: doc })
      }
    }
    return { version: this.version, asOf: this.asOf(), chunks }
  }
}
