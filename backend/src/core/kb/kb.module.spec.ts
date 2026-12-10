import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  ANSWER_GENERATOR,
  buildKbIngestor,
  buildReranker,
  chooseKbStore,
  KB_SOURCE_READERS,
  KB_STORE,
  kbScoreScale,
  KbModule,
  parseAllowFullWipeSources,
  parseRerankPool,
} from './kb.module'
import { AgenticAnswerGenerator, CODE_SEARCH_SYSTEM } from './answer/agentic-answer-generator'
import { MODEL_GATEWAY, type ModelGateway } from '../ai-provider'
import {
  COSINE_SCALE,
  RRF_SCALE,
  TieredAnswerGenerator,
  type ScoreScale,
} from './answer/tiered-answer-generator'
import type { KbAnswerGenerator } from './answer/answer.types'
import type { KbStore } from './kb-store'
import { KbReadService } from './kb-read.service'
import { RefreshQueue } from './refresh-queue'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor } from './kb-ingestor'
import { DEFAULT_RERANK_POOL, KbSearchService } from './kb-search.service'
import { KbVisibilityService } from './kb-visibility.service'
import { CachingEmbedder } from './caching-embedder'
import { PgVectorKbStore } from './pgvector-kb-store'
import { TeiReranker } from './tei-reranker'
import type { KbSourceReaders } from './kb-source-readers'
import { iterate, type SourceReader } from './source-reader'
import type { KbSource, SourceChange, SourceDocument } from './kb-shape'
import { PostgresTranslationStore } from './translation-store'

// Unit-tests the config-selected store seam (design 2026-07-16 §KbStore port, Task 6): `KB_PG_HOST`
// absent => the in-memory default; present => the real pgvector store, with the embedder dimension
// asserted at construction so a mock/e5 mixup fails fast at boot rather than at first insert.
// `chooseKbStore` only *constructs* a `Pool` (never connects) — these run with no real database.
// What KB_SOURCE_READERS binds, over a fixed list.
const listOf = (...readers: SourceReader[]): KbSourceReaders => ({ readers: () => readers })

describe('chooseKbStore', () => {
  it('returns InMemoryKbStore when KB_PG_HOST is absent', () => {
    const store = chooseKbStore(() => undefined, 64)
    expect(store).toBeInstanceOf(InMemoryKbStore)
  })

  it('returns PgVectorKbStore when the KB_PG_* group is set and the dimension matches', () => {
    const env: Record<string, string> = {
      KB_PG_HOST: '203.0.113.10',
      KB_PG_USER: 'kb_app',
      KB_PG_PASSWORD: 'p',
      KB_PG_VECTOR_DIM: '64',
    }
    const store = chooseKbStore((k) => env[k], 64)
    expect(store).toBeInstanceOf(PgVectorKbStore)
  })

  it('throws when the configured dimension mismatches the embedder', () => {
    const env: Record<string, string> = {
      KB_PG_HOST: 'h',
      KB_PG_USER: 'u',
      KB_PG_PASSWORD: 'p',
      KB_PG_VECTOR_DIM: '1024',
    }
    expect(() => chooseKbStore((k) => env[k], 64)).toThrow(/dimension/i)
  })
})

// A ConfigService stub — these helpers only ever read string keys off it.
const cfgOf = (env: Record<string, string>): ConfigService =>
  ({ get: (key: string) => env[key] }) as unknown as ConfigService

// A PgVectorKbStore without a database: `chooseKbStore` only constructs a `Pool`, never connects. Built
// once and shared, because every one of those Pools stays open for the life of the run and Jest reports
// a worker that could not exit over them.
let pgVectorStore: KbStore | undefined
function pgVectorStoreForTests(): KbStore {
  pgVectorStore ??= chooseKbStore(
    (k) => ({ KB_PG_HOST: 'h', KB_PG_USER: 'u', KB_PG_PASSWORD: 'p', KB_PG_VECTOR_DIM: '64' })[k],
    64,
  )
  return pgVectorStore
}

// Unit-tests the rerank seam (design 2026-08-04 §Task 4 / G3a). Rerank is off unless KB_RERANKER_URL
// is configured, and killable via KB_RERANK_ENABLED without a redeploy — `undefined` means the
// production retrieval path has no reranker on it at all.
describe('buildReranker', () => {
  it('returns undefined when KB_RERANKER_URL is absent', () => {
    expect(buildReranker(cfgOf({}))).toBeUndefined()
  })

  it('returns a TeiReranker when only KB_RERANKER_URL is set', () => {
    expect(buildReranker(cfgOf({ KB_RERANKER_URL: 'http://203.0.113.10:8081' }))).toBeInstanceOf(
      TeiReranker,
    )
  })

  it('returns undefined when the kill switch is off, even with a URL', () => {
    const cfg = cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANK_ENABLED: 'false' })
    expect(buildReranker(cfg)).toBeUndefined()
  })

  // An operator reaches for this switch during a TEI outage; it must work on the first spelling they
  // try, so the value is trimmed and lower-cased and every ordinary spelling of "off" counts.
  it.each(['false', 'FALSE', 'False', ' false ', '0', 'off', 'no'])(
    'treats KB_RERANK_ENABLED=%p as off',
    (value) => {
      const cfg = cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANK_ENABLED: value })
      expect(buildReranker(cfg)).toBeUndefined()
    },
  )

  it.each(['true', 'yes', '1', ''])('leaves rerank on for KB_RERANK_ENABLED=%p', (value) => {
    const cfg = cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANK_ENABLED: value })
    expect(buildReranker(cfg)).toBeInstanceOf(TeiReranker)
  })

  // This switch cannot fail safe: unrecognised means ON. `disabled`/`none`/`n`/`f` are exactly the
  // spellings an operator reaches for under pressure, and every one of them constructs a live
  // TeiReranker. Silently: nothing in buildReranker said a word. During the TEI outage the switch
  // exists for, that leaves rerank hammering a dead endpoint while the person who typed it believes
  // it is off, with the logs agreeing with them.
  it.each(['disabled', 'none', 'n', 'f', 'ture', 'off!'])(
    'warns that KB_RERANK_ENABLED=%p was not understood instead of quietly staying on',
    (value) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const cfg = cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANK_ENABLED: value })
      // Still on — the fix is not to guess what they meant, it is to stop the silence.
      expect(buildReranker(cfg)).toBeInstanceOf(TeiReranker)
      expect(warn).toHaveBeenCalledTimes(1)
      const message = String(warn.mock.calls[0][0])
      expect(message).toContain('KB_RERANK_ENABLED')
      expect(message).toContain(value.toLowerCase())
      // …and names a spelling that does work, so the warning is actionable on its own.
      expect(message).toContain('off')
      warn.mockRestore()
    },
  )

  it.each(['true', 'yes', 'on', '1', 'TRUE', ' on ', '', '   ', 'false', 'off', '0', 'no'])(
    'says nothing for KB_RERANK_ENABLED=%p, a value it does understand',
    (value) => {
      // Anti-vacuity for the warning above, on BOTH sides of the switch: a warning that fires for
      // every value is a warning nobody reads, and it must not fire for a working "off" either.
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      buildReranker(cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANK_ENABLED: value }))
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    },
  )

  it('stays quiet about an unrecognised value when there is no reranker URL to hammer', () => {
    // Nothing is being constructed and nothing is running, so there is no contradiction to report.
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(buildReranker(cfgOf({ KB_RERANK_ENABLED: 'disabled' }))).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('ignores a non-numeric or non-positive timeout (TeiReranker keeps its own default)', () => {
    for (const KB_RERANKER_TIMEOUT_MS of ['abc', '0', '-1', '']) {
      const cfg = cfgOf({ KB_RERANKER_URL: 'http://h:8081', KB_RERANKER_TIMEOUT_MS })
      expect(buildReranker(cfg)).toBeInstanceOf(TeiReranker)
    }
  })
})

describe('parseRerankPool', () => {
  it('reads KB_RERANK_POOL', () => {
    expect(parseRerankPool(cfgOf({ KB_RERANK_POOL: '12' }))).toBe(12)
  })

  it.each(['', 'abc', '0', '-5'])('falls back to the default for %p', (KB_RERANK_POOL) => {
    expect(parseRerankPool(cfgOf({ KB_RERANK_POOL }))).toBe(DEFAULT_RERANK_POOL)
  })

  it('falls back to the default when unset', () => {
    expect(parseRerankPool(cfgOf({}))).toBe(DEFAULT_RERANK_POOL)
  })
})

// The wipe guard's override (human ruling 2026-08-04). Unset must mean "guard on for every source" —
// a parse that turned an absent variable into a list containing the empty string would allow a reader
// whose sources() is empty, and the whole point is that the override is never reached by accident.
describe('parseAllowFullWipeSources', () => {
  it('splits a comma-separated list and trims it', () => {
    expect(parseAllowFullWipeSources(' gitlab , confluence ')).toEqual(['gitlab', 'confluence'])
  })

  it.each([undefined, '', '   ', ',', ' , '])('yields nothing for %p', (raw) => {
    expect(parseAllowFullWipeSources(raw)).toEqual([])
  })
})

// The JOIN between `parseAllowFullWipeSources` and `KbIngestor`'s `allowFullWipeSources` parameter.
// Both ends were already tested and the join was not, so deleting the argument from the provider
// factory left the whole suite green while making the guard permanently un-disarmable — the escape
// hatch that `.env.example` documents and the refusal message names would not exist, and an operator
// legitimately emptying a source would have no way through. That false-positive failure mode is as
// destructive as the false negative, so it is observed here through real ingest behaviour (does the
// wipe actually go through?) rather than through any accessor on the ingestor.
describe('buildKbIngestor', () => {
  const doc = (id: string): SourceDocument => ({
    id,
    source: 'confluence',
    url: `https://x/${id}`,
    title: { de: 'A', en: 'A', zh: 'A' },
    sourceLang: 'en',
    sourceLastModified: '2026-06-01T00:00:00Z',
    markdown: '# Title\n\nbody',
  })

  const readerOf = (changes: SourceChange[]): SourceReader => ({
    sources: () => ['confluence'],
    pull: () =>
      Promise.resolve({ mode: 'full' as const, changes: iterate(changes), commit: () => {} }),
  })

  const translationsStub = () => {
    const deleted: string[] = []
    const store = {
      deleteForDoc: async (id: string) => {
        deleted.push(id)
      },
    } as unknown as PostgresTranslationStore
    return { store, deleted }
  }

  const seedAndEmpty = async (env: Record<string, string>) => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const seed = buildKbIngestor(
      store,
      listOf(readerOf([doc('confluence:a'), doc('confluence:b')])),
      translations.store,
      cfgOf(env),
    )
    expect(seed).toBeInstanceOf(KbIngestor)
    await seed.ingestAll()
    const wiper = buildKbIngestor(store, listOf(readerOf([])), translations.store, cfgOf(env))
    const report = await wiper.ingestAll()
    return { store, report, translations }
  }

  it('leaves the guard armed when KB_ALLOW_FULL_WIPE_SOURCES is unset', async () => {
    const { store, report } = await seedAndEmpty({})
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect(await store.liveDocumentCount()).toBe(2)
  })

  it('disarms the guard for exactly the sources KB_ALLOW_FULL_WIPE_SOURCES names', async () => {
    const { store, report } = await seedAndEmpty({ KB_ALLOW_FULL_WIPE_SOURCES: ' confluence ' })
    expect(report.refusals).toEqual([])
    expect(report.tombstoned).toBe(2)
    expect(await store.liveDocumentCount()).toBe(0)
  })

  it('does not disarm it for a source the variable does not name', async () => {
    const { report } = await seedAndEmpty({ KB_ALLOW_FULL_WIPE_SOURCES: 'gitlab' })
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
  })

  // The other join in the same factory: the tombstone hook must reach the translation store, or a
  // deleted document's cached translations outlive it (spec kb-ai-translation §2).
  it('wires the tombstone hook to the translation store', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const cfg = cfgOf({})
    await buildKbIngestor(
      store,
      listOf(readerOf([doc('confluence:a'), doc('confluence:b')])),
      translations.store,
      cfg,
    ).ingestAll()
    await buildKbIngestor(
      store,
      listOf(readerOf([doc('confluence:a')])),
      translations.store,
      cfg,
    ).ingestAll()
    expect(translations.deleted).toEqual(['confluence:b'])
  })
})

// Round 4. `buildKbIngestor` is now exported and tested (above) — but the **join that consumes it**
// moved up one level and was itself unpinned: `useFactory: buildKbIngestor` in the `@Module` metadata.
// Replacing it with an inline factory that drops BOTH the allow-list and the `onTombstone` hook left
// the whole backend suite green and `tsc` at exit 0, i.e. a blast radius strictly larger than the
// defect that extraction was answering.
//
// Read off the module's own metadata and called with stubs — the pattern `gateway.module.spec.ts`
// already uses, and for the same reason it gives: booting `KbModule` would need a real Postgres
// (`PostgresTranslationStore`) so on this machine every assertion would early-return and the wiring
// would look covered while nothing ran. This asserts BEHAVIOUR through the factory rather than
// `useFactory === buildKbIngestor`: an identity check passes for any factory that happens to be that
// function even if the function stops doing the work, and fails for an equivalent inline one.
interface FactoryProvider {
  provide: unknown
  inject?: unknown[]
  useFactory?: (...args: never[]) => unknown
}

function providerFor(token: unknown): FactoryProvider {
  const providers = (Reflect.getMetadata('providers', KbModule) ?? []) as FactoryProvider[]
  const provider = providers.find((p) => p && p.provide === token)
  if (!provider?.useFactory) {
    throw new Error('KbModule declares no factory for that token')
  }
  return provider
}

describe('KbModule wires the ingestor it declares', () => {
  const doc = (id: string): SourceDocument => ({
    id,
    source: 'confluence',
    url: `https://x/${id}`,
    title: { de: 'A', en: 'A', zh: 'A' },
    sourceLang: 'en',
    sourceLastModified: '2026-06-01T00:00:00Z',
    markdown: '# Title\n\nbody',
  })

  const readerOf = (changes: SourceChange[]): SourceReader => ({
    sources: () => ['confluence'],
    pull: () =>
      Promise.resolve({ mode: 'full' as const, changes: iterate(changes), commit: () => {} }),
  })

  const translationsStub = () => {
    const deleted: string[] = []
    const store = {
      deleteForDoc: async (id: string) => {
        deleted.push(id)
      },
    } as unknown as PostgresTranslationStore
    return { store, deleted }
  }

  // A drifted `inject` array is the other way this provider breaks: the positional arguments shift and
  // the ingestor is built over the wrong collaborators — with `ConfigService` last, silently.
  it('injects exactly what the factory consumes, in order', () => {
    expect(providerFor(KbIngestor).inject).toEqual([
      KB_STORE,
      KB_SOURCE_READERS,
      PostgresTranslationStore,
      ConfigService,
    ])
  })

  // Both joins, through the provider the app actually boots with.
  it('builds an ingestor that honours KB_ALLOW_FULL_WIPE_SOURCES and the tombstone hook', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const build = (env: Record<string, string>, changes: SourceChange[]) =>
      providerFor(KbIngestor).useFactory!(
        ...([store, listOf(readerOf(changes)), translations.store, cfgOf(env)] as never[]),
      ) as KbIngestor

    await build({}, [doc('confluence:a'), doc('confluence:b')]).ingestAll()
    // Join 1 — the escape hatch exists: without the allow-list argument this pull would be refused.
    const wiped = await build({ KB_ALLOW_FULL_WIPE_SOURCES: 'confluence' }, []).ingestAll()
    expect(wiped.refusals).toEqual([])
    expect(wiped.tombstoned).toBe(2)
    expect(await store.liveDocumentCount()).toBe(0)
    // Join 2 — the tombstone hook reached the translation store, so cached translations do not
    // outlive the documents they translate.
    expect(translations.deleted.sort()).toEqual(['confluence:a', 'confluence:b'])
  })

  // Guard on the guard: with the allow-list dropped the SAME pull must be refused, so the assertion
  // above cannot be satisfied by a factory that simply never refuses anything.
  it('and still refuses that pull when the variable does not name the source', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const build = (env: Record<string, string>, changes: SourceChange[]) =>
      providerFor(KbIngestor).useFactory!(
        ...([store, listOf(readerOf(changes)), translations.store, cfgOf(env)] as never[]),
      ) as KbIngestor
    await build({}, [doc('confluence:a'), doc('confluence:b')]).ingestAll()
    const refused = await build({ KB_ALLOW_FULL_WIPE_SOURCES: 'gitlab' }, []).ingestAll()
    expect(refused.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
  })

  // The refused-pull summary, driven through the REAL RefreshQueue provider. Before `report.created`
  // was rolled back, this printed `ERROR … Nothing was changed` and then, one line later,
  // `LOG KB ingest: 2 created, 0 updated, 0 tombstoned` — and the same `created: 2` reached
  // GET /api/kb/refresh/status through `lastReport`.
  it('logs a refusal with no contradicting success summary behind it', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const seed = providerFor(KbIngestor).useFactory!(
      ...([
        store,
        listOf(readerOf([doc('confluence:a'), doc('confluence:b')])),
        translations.store,
        cfgOf({}),
      ] as never[]),
    ) as KbIngestor
    await seed.ingestAll()
    const wrongBranch = providerFor(KbIngestor).useFactory!(
      ...([
        store,
        listOf(readerOf([doc('confluence:x'), doc('confluence:y')])),
        translations.store,
        cfgOf({}),
      ] as never[]),
    ) as KbIngestor

    const logs: string[] = []
    const errors: string[] = []
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((m) => {
      logs.push(String(m))
    })
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    const queue = providerFor(RefreshQueue).useFactory!(
      ...([wrongBranch] as never[]),
    ) as RefreshQueue
    queue.trigger()
    for (let i = 0; i < 500 && queue.status().state !== 'idle'; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    logSpy.mockRestore()
    errSpy.mockRestore()
    queue.stop()

    // The POSITIVE twin of the "says what it did delete" test below. Without it the residue clause's
    // zero branch is unpinned at this call site: the module used to carry its own copy of the
    // `explicitlyTombstoned > 0` ternary, and relaxing it to `>= 0` made every ordinary refusal print
    // "0 document(s) … could not be restored" with the whole suite still green.
    const refusal = errors.find((m) => m.includes('REFUSED a full pull'))
    expect(refusal).toContain('The corpus is exactly as it was before the pull.')
    expect(logs.filter((m) => m.startsWith('KB ingest:'))).toEqual([])
    expect(queue.status().lastReport?.created).toBe(0)
    expect(queue.status().lastReport?.refusals).toHaveLength(1)
    expect(await store.liveDocumentCount()).toBe(2)
  })

  // The other half of the same honesty: when a refused listing DID delete something (an explicit
  // `deleted: true` the streaming loop applied before the guard ran), the operator line must not say
  // "Nothing was changed" — and the summary that reports that one real deletion must still print.
  it('says what a refused pull did delete, instead of claiming nothing changed', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const ingestor = (changes: SourceChange[]) =>
      providerFor(KbIngestor).useFactory!(
        ...([store, listOf(readerOf(changes)), translations.store, cfgOf({})] as never[]),
      ) as KbIngestor
    await ingestor([doc('confluence:a'), doc('confluence:b'), doc('confluence:c')]).ingestAll()

    const logs: string[] = []
    const errors: string[] = []
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((m) => {
      logs.push(String(m))
    })
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    const queue = providerFor(RefreshQueue).useFactory!(
      ...([
        ingestor([
          { id: 'confluence:c', source: 'confluence', deleted: true },
          doc('confluence:x'),
        ]),
      ] as never[]),
    ) as RefreshQueue
    queue.trigger()
    for (let i = 0; i < 500 && queue.status().state !== 'idle'; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    logSpy.mockRestore()
    errSpy.mockRestore()
    queue.stop()

    const refusal = errors.find((m) => m.includes('REFUSED a full pull'))
    expect(refusal).toContain('1 document(s) that this same listing explicitly marked deleted')
    expect(refusal).not.toContain('The corpus is exactly as it was before the pull.')
    // …and the deletion that really happened is still summarised, because it really happened.
    expect(logs.filter((m) => m.startsWith('KB ingest:'))).toEqual([
      expect.stringContaining('0 created, 0 updated, 1 tombstoned'),
    ])
    expect(await store.liveDocumentCount()).toBe(2)
  })

  // The third way the ERROR and the summary could contradict each other, and the one round 4 left open:
  // a refused listing that carried a change for a document OUTSIDE the reader's own sources(). That
  // write is an in-place `updated`, so `rollBack` (which only re-tombstones what this pull CREATED)
  // cannot undo it and `report.created -= rolledBack` does not un-count it — the refusal used to print
  // "The corpus is exactly as it was" directly above `LOG KB ingest: 0 created, 1 updated`.
  it('admits an out-of-scope update it could not roll back, instead of denying it', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const foreign = (markdown: string): SourceDocument => ({
      ...doc('gitlab:g'),
      source: 'gitlab',
      markdown,
    })
    const reader = (sources: KbSource[], changes: SourceChange[]): SourceReader => ({
      sources: () => sources,
      pull: () =>
        Promise.resolve({ mode: 'full' as const, changes: iterate(changes), commit: () => {} }),
    })
    const ingestorOver = (readers: SourceReader[]) =>
      providerFor(KbIngestor).useFactory!(
        ...([store, listOf(...readers), translations.store, cfgOf({})] as never[]),
      ) as KbIngestor
    // Two live 'confluence' documents (the ones the refusal is about) and one live 'gitlab' document.
    await ingestorOver([
      reader(['confluence'], [doc('confluence:a'), doc('confluence:b')]),
      reader(['gitlab'], [foreign('# T\n\nversion one')]),
    ]).ingestAll()

    const logs: string[] = []
    const errors: string[] = []
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((m) => {
      logs.push(String(m))
    })
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    const queue = providerFor(RefreshQueue).useFactory!(
      ...([
        // An 'confluence' reader whose listing renews none of its own documents and rewrites somebody
        // else's — the wrong-branch shape, with one foot outside its own scope.
        ingestorOver([
          reader(['confluence'], [foreign('# T\n\nversion two'), doc('confluence:x')]),
        ]),
      ] as never[]),
    ) as RefreshQueue
    queue.trigger()
    for (let i = 0; i < 500 && queue.status().state !== 'idle'; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    logSpy.mockRestore()
    errSpy.mockRestore()
    queue.stop()

    const refusal = errors.find((m) => m.includes('REFUSED a full pull'))
    expect(refusal).toContain("1 document(s) whose source lies OUTSIDE this reader's own sources()")
    expect(refusal).not.toContain('The corpus is exactly as it was before the pull.')
    // The write really did persist — which is why denying it was the bug, and why the summary that
    // reports it must still print.
    expect(logs.filter((m) => m.startsWith('KB ingest:'))).toEqual([
      expect.stringContaining('0 created, 1 updated, 0 tombstoned'),
    ])
    expect((await store.get('gitlab:g'))?.chunks[0].content).toContain('version two')
    expect(queue.status().lastReport?.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 1,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 1,
      },
    ])
  })

  // A refusal does not abort the run (KbIngestor keeps going per reader), so ONE refresh can carry
  // several — and only the first was ever announced under test. The report entry is not the guard
  // here: `lastReport.refusals` is built by the ingestor and stays complete however few of them this
  // provider prints. What an operator sees is the ERROR line, so the ERROR lines are what is counted.
  it('announces every refusal of one refresh, not just the first', async () => {
    const store = new InMemoryKbStore()
    const translations = translationsStub()
    const sourced = (source: KbSource, changes: SourceChange[]): SourceReader => ({
      sources: () => [source],
      pull: () =>
        Promise.resolve({ mode: 'full' as const, changes: iterate(changes), commit: () => {} }),
    })
    const ingestorOver = (readers: SourceReader[]) =>
      providerFor(KbIngestor).useFactory!(
        ...([store, listOf(...readers), translations.store, cfgOf({})] as never[]),
      ) as KbIngestor
    await ingestorOver([
      sourced('confluence', [doc('confluence:a'), doc('confluence:b')]),
      sourced('gitlab', [{ ...doc('gitlab:g'), source: 'gitlab' }]),
    ]).ingestAll()

    const logs: string[] = []
    const errors: string[] = []
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation((m) => {
      logs.push(String(m))
    })
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    // Both upstreams list nothing at once (a shared credential expiring does exactly this), so both
    // readers refuse in the same run.
    const queue = providerFor(RefreshQueue).useFactory!(
      ...([ingestorOver([sourced('confluence', []), sourced('gitlab', [])])] as never[]),
    ) as RefreshQueue
    queue.trigger()
    for (let i = 0; i < 500 && queue.status().state !== 'idle'; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    logSpy.mockRestore()
    errSpy.mockRestore()
    queue.stop()

    const announced = errors
      .filter((m) => m.includes('REFUSED a full pull'))
      .map((m) => /REFUSED a full pull for '([^']*)'/.exec(m)?.[1])
    expect(announced).toEqual(['confluence', 'gitlab'])
    expect(errors.filter((m) => m.includes('live document(s) of that source'))).toHaveLength(2)
    expect(logs.filter((m) => m.startsWith('KB ingest:'))).toEqual([])
    // Both refusals are real: neither corpus was wiped.
    expect(await store.liveDocumentCount()).toBe(3)
  })
})

// The ANSWER_GENERATOR factory had NO test at all before this block — `KB_CONFIDENCE_THRESHOLD` did
// not appear in a single spec — so every join it makes (config -> parse -> streamer -> which
// constructor argument) was unpinned. It is read off the module metadata with `providerFor`, the same
// way the ingestor above is, and for the same reason: booting `KbModule` would want a real Postgres.
//
// `CODE_SEARCH_ROOTS` is the reason it exists now (spec §3.1). Its three states are NOT
// interchangeable and that is exactly what is asserted: unset -> no code channel and the object graph
// is byte-for-byte today's; set to a directory that is gone -> the same, silently; set to a relative
// path -> the module refuses to start, because a wrong root means "the range the model can reach is
// not the range operations think it is", and that divergence is invisible at runtime.
describe('KbModule wires the answer generator it declares', () => {
  // Assembly only binds a streamer per purpose (`streamer()` is lazy): the route is read at the
  // call, so a stub with that one method stands in for the gateway here.
  const gatewayStub = { streamer: () => async function* () {} } as unknown as ModelGateway

  // Nothing on the read service is touched at construction time; the generators only store it.
  const readStub = {} as unknown as KbReadService

  // Explicit keys win, everything else falls through to `process.env` — which is what the real
  // ConfigService does. So the env-var-driven cases below read naturally, while a key that needs an
  // exact value (`KB_CONFIDENCE_THRESHOLD`) can be fed directly without touching the process.
  const answerCfg = (env: Record<string, string> = {}): ConfigService =>
    ({ get: (key: string) => env[key] ?? process.env[key] }) as unknown as ConfigService

  // The store is a real argument now: the confidence gate's scale is a property of the store this
  // deployment constructed, so the factory cannot be exercised without one. In-memory unless a case
  // says otherwise, which is what the local backend runs.
  const buildAnswerGenerator = (
    env: Record<string, string> = {},
    store: KbStore = new InMemoryKbStore(),
  ): KbAnswerGenerator =>
    providerFor(ANSWER_GENERATOR).useFactory!(
      ...([gatewayStub, readStub, answerCfg(env), store] as never[]),
    ) as KbAnswerGenerator

  const pgStore = (): KbStore => pgVectorStoreForTests()

  // TieredAnswerGenerator keeps its collaborators private and exposes no accessor. What this task
  // wires IS one of those constructor arguments, so it is read back directly — an assertion through
  // `generate()` would need a live model round instead.
  interface TieredInternals {
    agentic: AgenticAnswerGenerator | null
    agenticWithCode: AgenticAnswerGenerator | null
    confidenceThreshold: number
  }
  const internals = (g: KbAnswerGenerator): TieredInternals => g as unknown as TieredInternals

  // Cleared before each case (and restored after) so nothing here reads the developer's own shell —
  // `answerCfg` deliberately falls through to process.env, which is also how it could read it.
  const ENV_KEYS = ['CODE_SEARCH_ROOTS', 'KB_CONFIDENCE_THRESHOLD'] as const
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
    for (const k of ENV_KEYS) {
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = saved[k]
      }
    }
  })

  it('injects exactly what the factory consumes, in order', () => {
    expect(providerFor(ANSWER_GENERATOR).inject).toEqual([
      MODEL_GATEWAY,
      KbReadService,
      ConfigService,
      KB_STORE,
    ])
  })

  it('the code channel is null when CODE_SEARCH_ROOTS is not configured — the wiring does not fail because of it', () => {
    delete process.env.CODE_SEARCH_ROOTS
    expect(() => buildAnswerGenerator()).not.toThrow()
  })

  // The zero-regression guarantee, stated structurally: with the variable unset the third constructor
  // argument is still `null`, so escalation resolves to the very same object it did before this task.
  it('leaves the code channel null when CODE_SEARCH_ROOTS is unset', () => {
    delete process.env.CODE_SEARCH_ROOTS
    const generator = buildAnswerGenerator()
    expect(generator).toBeInstanceOf(TieredAnswerGenerator)
    expect(internals(generator).agentic).toBeInstanceOf(AgenticAnswerGenerator)
    expect(internals(generator).agenticWithCode).toBeNull()
  })

  it('degrades silently when CODE_SEARCH_ROOTS holds a directory that does not exist, instead of keeping the whole module from starting', () => {
    process.env.CODE_SEARCH_ROOTS = '/definitely/not/here'
    expect(() => buildAnswerGenerator()).not.toThrow()
    delete process.env.CODE_SEARCH_ROOTS
  })

  // …and "does not throw" is not the whole claim: a root that is gone must leave NO code channel, or
  // the CLI would be pointed at a directory that does not exist on the first deep search.
  it('drops a root that is not there and keeps the code channel null', () => {
    process.env.CODE_SEARCH_ROOTS = '/definitely/not/here'
    expect(internals(buildAnswerGenerator()).agenticWithCode).toBeNull()
  })

  it('**fails loudly** when CODE_SEARCH_ROOTS holds a relative path — that kind of configuration error is invisible at runtime', () => {
    process.env.CODE_SEARCH_ROOTS = 'relative/dir'
    expect(() => buildAnswerGenerator()).toThrow(/absolute/)
    delete process.env.CODE_SEARCH_ROOTS
  })

  // The other half of the parse's loud branch, wired through the factory rather than only unit-tested
  // on the parser: a `..` segment is the same class of mistake and must also stop the boot. Matched on
  // the branch's own wording, not on `/\.\./` — every one of these errors echoes the offending path,
  // so a `..`-shaped pattern is also satisfied by the absolute-path branch and would not notice the
  // two being confused.
  it('refuses to start on a root containing a ".." segment', () => {
    process.env.CODE_SEARCH_ROOTS = `${__dirname}/../..`
    expect(() => buildAnswerGenerator()).toThrow(/must not contain/)
  })

  // A usable root builds the code channel whatever the environment says: whether the route behind
  // `kb-code-search` can serve it is decided at the call (TieredAnswerGenerator asks the gateway),
  // never by what happens to be installed on this box.
  it('builds the code channel from a usable root, with its own system prompt', () => {
    process.env.CODE_SEARCH_ROOTS = __dirname
    const { agentic, agenticWithCode } = internals(buildAnswerGenerator())
    expect(agenticWithCode).toBeInstanceOf(AgenticAnswerGenerator)
    // Two generators, not one reconfigurable one: the object on the non-code path must be a different
    // instance, or "an ordinary ask behaves exactly as it does today" would stop being structural.
    expect(agenticWithCode).not.toBe(agentic)
    // The fourth argument is not optional in practice: without it the model is handed Grep with no
    // word about when to use it (spec §5.3).
    expect((agenticWithCode as unknown as { system: string }).system).toBe(CODE_SEARCH_SYSTEM)
    expect((agentic as unknown as { system: string }).system).not.toBe(CODE_SEARCH_SYSTEM)
  })

  it('hands the gateway to the tier, so the escalation channel is checked at the call', () => {
    expect((buildAnswerGenerator() as unknown as { gate: unknown }).gate).toBe(gatewayStub)
  })

  // KB_CONFIDENCE_THRESHOLD reached the constructor untested until now; the code-search work moved the
  // lines around it, which is exactly when an unpinned argument goes missing. The value has to suit the
  // store under test since the 2026-09-17 ruling: 0.02 is inside the in-memory store's RRF band, 0.8 is
  // a cosine number and only means anything on pgvector.
  it('reads KB_CONFIDENCE_THRESHOLD into the tier threshold', () => {
    const generator = buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '0.02' })
    expect(internals(generator).confidenceThreshold).toBe(0.02)
  })

  it('reads a cosine threshold into it on a pgvector deployment', () => {
    const generator = buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '0.8' }, pgStore())
    expect(internals(generator).confidenceThreshold).toBe(0.8)
  })

  it.each([undefined, 'abc'])(
    'falls back to the in-memory default for KB_CONFIDENCE_THRESHOLD=%p',
    (value) => {
      const env: Record<string, string> =
        value === undefined ? {} : { KB_CONFIDENCE_THRESHOLD: value }
      expect(internals(buildAnswerGenerator(env)).confidenceThreshold).toBe(0.015)
    },
  )

  // …and the default is the SCALE's, not one number for every deployment. This is the half that was
  // impossible before: one constant cannot be a gate on an RRF band of 0.0164..0.0328 and on raw e5
  // cosine at the same time.
  it('gives a pgvector deployment its own default instead of the in-memory one', () => {
    expect(internals(buildAnswerGenerator({}, pgStore())).confidenceThreshold).toBe(
      COSINE_SCALE.defaultThreshold,
    )
  })

  // The startup guard (ruling 2026-09-17 §5.1). 0.015 is what `.env.example` ships and what the
  // developer's local backend runs, and on the in-memory store it sits below the lowest score a
  // non-empty retrieval can produce, so that gate had never once fired on anything but zero hits.
  // Refused out loud now, rather than installed and left dead for the life of the deployment.
  it('refuses a configured threshold the active store can never produce, and says so out loud', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const generator = buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '0.015' })
    expect(internals(generator).confidenceThreshold).toBe(0.015)
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('KB_CONFIDENCE_THRESHOLD=0.015')
    expect(message).toContain('0.016393')
    warn.mockRestore()
  })

  // The same number on the container stack: also dead there (e5 puts an off-topic hit at ~0.72), and
  // this is the case that would otherwise come back the next time somebody switches stores.
  it('refuses it on a pgvector deployment too, and falls back to that scale', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const generator = buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '0.015' }, pgStore())
    expect(internals(generator).confidenceThreshold).toBe(COSINE_SCALE.defaultThreshold)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  // Recorded and now answered: `KB_CONFIDENCE_THRESHOLD=` (present but empty, the shape a half-filled
  // .env has) is `Number('') === 0`, which is finite, so it used to pin the threshold at 0 and switch
  // low-confidence escalation off in silence. It is outside every scale this repo has, so it is now
  // refused like any other unusable value rather than obeyed.
  it('refuses an empty KB_CONFIDENCE_THRESHOLD instead of taking it literally as 0', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const generator = buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '' })
    expect(internals(generator).confidenceThreshold).toBe(0.015)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  // Anti-vacuity for the warning, and the reason the ordinary line exists at all: a gate that cannot
  // fire must be visible on a boot where nobody misconfigured anything, or the next store switch
  // brings the silence straight back.
  it('says which scale and which threshold are in force even when nothing is wrong', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    buildAnswerGenerator({ KB_CONFIDENCE_THRESHOLD: '0.02' })
    expect(warn).not.toHaveBeenCalled()
    const line = log.mock.calls.map((c) => String(c[0])).find((m) => m.includes('confidence gate'))
    expect(line).toContain('RRF')
    expect(line).toContain('0.02')
    warn.mockRestore()
    log.mockRestore()
  })
})

// Which scale the confidence gate is measured against. The answer decides whether a configured number
// is a gate or a dead line, and it is a property of the STORE, so it is asked of the store first.
describe('kbScoreScale', () => {
  it('reads the in-memory store as the RRF scale', () => {
    expect(kbScoreScale(new InMemoryKbStore(), false)).toBe(RRF_SCALE)
  })

  it('reads a pgvector store as raw cosine', () => {
    expect(kbScoreScale(pgVectorStoreForTests(), false)).toBe(COSINE_SCALE)
  })

  // The contract, and the whole point of the shape: a store that answers for itself is believed, and
  // the fallback above is not consulted. `kb-store.ts` does not declare `scoreScale()` yet, so this is
  // the case that keeps the seam alive until it does.
  it('asks the store before classifying it', () => {
    const own: ScoreScale = {
      name: 'a scale of its own',
      min: 2,
      max: 4,
      defaultThreshold: 3,
      meaning: 'test',
    }
    const store = Object.assign(new InMemoryKbStore(), { scoreScale: () => own })
    expect(kbScoreScale(store, false)).toBe(own)
  })

  // A reranker rewrites every score with its own cross-encoder output, so the range the guard would
  // judge an operator's number against is no longer the store's.
  it('says a reranked path is no longer the store scale', () => {
    const scale = kbScoreScale(new InMemoryKbStore(), true)
    expect(scale.name).toContain('reranker')
    expect(scale.min).toBe(Number.NEGATIVE_INFINITY)
    expect(scale.defaultThreshold).toBe(RRF_SCALE.defaultThreshold)
  })
})

// The embedder cache holds passage vectors only, and each CachingEmbedder reads the whole file into its
// own map when it is built. Search embeds queries and would never hit it, so only ingestion takes one.
describe('KbModule gives the embedder cache to ingestion only', () => {
  it('caches the ingestor embedder and leaves the search embedder uncached', () => {
    const env = {
      KB_EMBEDDER_URL: 'http://tei.invalid',
      KB_EMBEDDER_CACHE_FILE: join(mkdtempSync(join(tmpdir(), 'kb-embed-')), 'cache.jsonl'),
    }
    const embedderOf = (built: unknown) => (built as { embedder: unknown }).embedder
    const ingestor = providerFor(KbIngestor).useFactory!(
      ...([new InMemoryKbStore(), listOf(), {}, cfgOf(env)] as never[]),
    )
    const search = providerFor(KbSearchService).useFactory!(
      ...([new InMemoryKbStore(), new KbVisibilityService(), cfgOf(env)] as never[]),
    )

    expect(embedderOf(ingestor)).toBeInstanceOf(CachingEmbedder)
    expect(embedderOf(search)).not.toBeInstanceOf(CachingEmbedder)
  })
})
