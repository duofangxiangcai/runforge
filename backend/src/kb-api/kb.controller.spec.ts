import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { GovernanceService } from '../core/governance/governance.service'
import { MockEmbedder } from '../core/kb/embedding'
import { InMemoryKbStore } from '../core/kb/in-memory-kb-store'
import { KbIndex } from '../core/kb/kb-index'
import { KbIngestor, type IngestionReport } from '../core/kb/kb-ingestor'
import { KbReadService } from '../core/kb/kb-read.service'
import { KbSearchService } from '../core/kb/kb-search.service'
import { KbVisibilityService } from '../core/kb/kb-visibility.service'
import { RefreshQueue } from '../core/kb/refresh-queue'
import { MockSourceReader } from '../core/kb/source-reader'
import { RetrieveThenGenerate } from '../core/kb/answer/retrieve-then-generate'
import { TemplateAnswerGenerator } from '../core/kb/answer/template-answer-generator'
import type { AnswerEvent, KbAnswerGenerator } from '../core/kb/answer/answer.types'
import { PluginKbCliAnswerService } from '../core/kb/answer/plugin-kb-cli-answer.service'
import type { PluginKb } from '../core/kb/plugin-kb-config'
import { TranslationService, type TranslateFn } from '../core/kb/translation.service'
import type { PostgresTranslationStore, TranslationRow } from '../core/kb/translation-store'
import { DEFAULT_LAYER_RULES } from '../core/kb/write/layer'
import { KbStoreWriteCorpus, wikiDocumentId } from '../core/kb/write/write-corpus'
import { KbController } from './kb.controller'
import type { Response } from 'express'

// One stored wiki page, as the wiki source reader will write it once there is one: a page is
// `wiki:<wiki>/<page path>` (`write-corpus.ts`'s `WIKI_ID_PREFIX`). Written straight into the store
// here, because no source reader ingests a wiki yet (see `KbController.memory`).
async function seedWikiPage(
  store: InMemoryKbStore,
  wiki: string,
  page: string,
  body: string,
): Promise<string> {
  const id = wikiDocumentId(wiki, page)
  await store.upsert({
    id,
    source: 'gitlab',
    url: `https://gitlab.example.com/${wiki}/-/wikis/${page}`,
    title: { de: page, en: page, zh: page },
    sourceLang: 'en',
    contentHash: `hash-${page}`,
    sourceLastModified: '2026-09-09T00:00:00.000Z',
    ingestedAt: '2026-09-09T00:00:00.000Z',
    tombstoned: false,
    chunks: [
      {
        id: `${id}#0`,
        documentId: id,
        anchor: page,
        ordinal: 0,
        content: body,
        tokens: [],
        embedding: [],
      },
    ],
  })
  return id
}

// A single CLI-capable plugin-KB registration for route-B tests (mirrors parsePluginKbConfigs output).
const PK_REGISTRY: PluginKb[] = [
  {
    id: 'pk',
    label: 'Paradise Knowledge',
    repoPath: '/repo',
    contentRoots: ['projects'],
    excludeDirs: [],
    sourceLang: 'de',
    pluginId: 'pk',
    researchAgent: 'pk:research',
    modes: ['ingested', 'cli'],
  },
]

// The route-B double. `requireCliRoute` is the **real** admission check (delegated to a real service
// over the same registry) on purpose: stubbing it out would let these tests pass while the refusal
// they exist to prove never runs. Only the streaming half is faked: no pk CLI is spawned here.
function cliAnswerDouble(
  generate: (...args: never[]) => AsyncIterable<AnswerEvent> = async function* () {},
  binFinder: () => string | null = () => '/usr/bin/claude',
  registry: PluginKb[] = PK_REGISTRY,
): PluginKbCliAnswerService {
  const real = new PluginKbCliAnswerService(registry, binFinder)
  return {
    generate,
    sessionFor: () => undefined,
    // `string | undefined` on purpose: a missing `kb` is one of the refusals this double must let
    // through to the real admission check, not something the double narrows away.
    requireCliRoute: (id: string | undefined) => real.requireCliRoute(id),
  } as unknown as PluginKbCliAnswerService
}

// A no-op CLI answer service for tests that never exercise route B.
function stubCliAnswer(): PluginKbCliAnswerService {
  return cliAnswerDouble()
}

// A minimal Express Response double that accumulates SSE writes into `body` and records event handlers
// so a test can drive `res.on('close')` (the client-disconnect abort path) via `triggerClose()`.
// `headers` is recorded rather than discarded because "the refusal happens before the stream starts"
// is otherwise unobservable: `res.set()` stages the 200 + text/event-stream, and a double that throws
// its argument away lets a check that runs too late still look like it ran in time.
function fakeRes(): Response & {
  body: string
  headers: Record<string, string>
  triggerClose: () => void
} {
  const handlers: Record<string, () => void> = {}
  const res = {
    body: '',
    headers: {} as Record<string, string>,
    set(fields: Record<string, string>) {
      Object.assign(res.headers, fields)
      return res
    },
    write(s: string) {
      res.body += s
      return true
    },
    end() {
      return res
    },
    on(event: string, cb: () => void) {
      handlers[event] = cb
      return res
    },
    triggerClose() {
      handlers.close?.()
    },
  }
  return res as unknown as Response & {
    body: string
    headers: Record<string, string>
    triggerClose: () => void
  }
}

// In-memory translation store double (no DB in controller tests).
class FakeTranslationStore {
  rows = new Map<string, TranslationRow>()
  get(docId: string, lang: 'de' | 'zh') {
    return Promise.resolve(this.rows.get(`${docId}:${lang}`) ?? null)
  }
  upsert(row: Omit<TranslationRow, 'createdAt'>) {
    this.rows.set(`${row.docId}:${row.lang}`, { ...row, createdAt: 'now' })
    return Promise.resolve()
  }
  deleteForDoc() {
    return Promise.resolve()
  }
}

const TOKEN = 'Bearer tok-wang'
// codeSearch admin gate (spec §4): `wang`'s registered role is a plain 'CN Developer', not
// ADMIN_ROLE, so TOKEN doubles as the non-admin bearer. `admin` is registered in beforeEach below.
const NON_ADMIN_BEARER = TOKEN
const ADMIN_BEARER = 'Bearer tok-admin'

describe('KbController (BFF: authenticated, governed, read-only)', () => {
  let controller: KbController
  let audit: AuditStore
  let auth: AuthService
  let read: KbReadService
  let index: KbIndex
  let store: InMemoryKbStore
  let queue: RefreshQueue
  let governance: GovernanceService
  let refreshRuns: number

  beforeEach(async () => {
    index = new KbIndex()
    store = new InMemoryKbStore(index)
    const ingestor = new KbIngestor(store, new MockSourceReader(), new MockEmbedder())
    await ingestor.ingestAll()
    const search = new KbSearchService(store, new KbVisibilityService(), new MockEmbedder())
    read = new KbReadService(store, search, new KbVisibilityService())
    audit = new AuditStore()
    governance = new GovernanceService(audit)
    governance.registerWrite('kb.refresh')
    auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    auth.register('tok-admin', { username: 'admin', role: ADMIN_ROLE, side: 'DE' })
    refreshRuns = 0
    queue = new RefreshQueue(async () => {
      refreshRuns++
      return ingestor.ingestAll()
    }, 0)
    controller = build(async () => 'перевод')
  })

  function build(
    translate: TranslateFn | null,
    overrides?: {
      generator?: KbAnswerGenerator
      cliAnswer?: PluginKbCliAnswerService
      registry?: PluginKb[]
    },
  ): KbController {
    const translations = new TranslationService(
      store,
      new FakeTranslationStore() as never as PostgresTranslationStore,
      translate,
      'test-model',
    )
    return new KbController(
      auth,
      governance,
      read,
      overrides?.generator ?? new RetrieveThenGenerate(read, new TemplateAnswerGenerator()),
      queue,
      store,
      translations,
      overrides?.cliAnswer ?? stubCliAnswer(),
      overrides?.registry ?? PK_REGISTRY,
      // The SAME reader the draft chain and the event backstop use, over the same store, so the
      // memory read cannot answer with a page assembled differently from the one the gate judged
      // (`write-corpus.ts`'s `WriteCorpusPort`).
      new KbStoreWriteCorpus(store, DEFAULT_LAYER_RULES),
    )
  }

  async function collect(gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
    const out: AnswerEvent[] = []
    for await (const ev of gen) out.push(ev)
    return out
  }

  it('rejects every read when unauthenticated (401 before any work)', () => {
    // Authentication fails synchronously at the front of the envelope, before any governed read.
    expect(() => controller.tree(undefined)).toThrow(UnauthorizedException)
    expect(() => controller.search('sepa', undefined, undefined)).toThrow(UnauthorizedException)
    expect(() => controller.document('confluence:billing/sepa-mandate', undefined)).toThrow(
      UnauthorizedException,
    )
  })

  it('browses a source → document tree for an authenticated caller', async () => {
    const tree = await controller.tree(TOKEN)
    expect(tree.length).toBeGreaterThan(0)
    expect(tree.every((n) => n.type === 'source')).toBe(true)
    expect(tree.flatMap((n) => n.children ?? []).length).toBeGreaterThan(0)
  })

  it('returns a document projected into the read contract', async () => {
    const doc = await controller.document('confluence:billing/sepa-mandate', TOKEN)
    expect(doc.source).toBe('confluence')
    expect(doc.title.zh).toBeTruthy()
    expect(doc.body[doc.sourceLang]).toContain('mandate')
    expect(doc.translations[doc.sourceLang]).toBe('authoritative')
  })

  it('404s an unknown document id', async () => {
    await expect(controller.document('nope:missing', TOKEN)).rejects.toThrow(NotFoundException)
  })

  it('searches with citations through the shared reader', async () => {
    const result = await controller.search('sepa mandate', '3', TOKEN)
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits[0].via.anchor).toBeTruthy()
    expect(result.asOf).toBeTruthy()
  })

  it('resolves a citation to its document + anchor, and 404s a non-resolving one', async () => {
    const result = await controller.search('sepa mandate export nightly', undefined, TOKEN)
    const cite = result.hits[0].via
    const resolved = await controller.citation(cite.documentId, cite.anchor, TOKEN)
    expect(resolved.document.id).toBe(cite.documentId)
    expect(resolved.anchor).toBe(cite.anchor)
    expect(resolved.snippet).toBeTruthy()

    await expect(controller.citation(cite.documentId, 'No Such Heading', TOKEN)).rejects.toThrow(
      NotFoundException,
    )
  })

  it('askStream: grounded answer events for a retrieved question, citations subset of hits', async () => {
    const identity = auth.authenticate('tok-wang')
    const events = await collect(
      controller.askStream(identity, 'sepa mandate export', { limit: 3 }),
    )
    expect(events.at(-1)).toEqual({ type: 'done' })
    const hits = (await read.searchKb('sepa mandate export', 'wang', 3)).hits
    const cites = (
      events.find((e) => e.type === 'citations') as Extract<AnswerEvent, { type: 'citations' }>
    ).citations
    expect(cites.length).toBeGreaterThan(0)
    expect(
      cites.every((c) =>
        hits.some((h) => h.via.documentId === c.documentId && h.via.anchor === c.anchor),
      ),
    ).toBe(true)
  })

  it('askStream: audits the question as a kb.ask egress read', async () => {
    const identity = auth.authenticate('tok-wang')
    await collect(controller.askStream(identity, 'sepa', { limit: 3 }))
    expect(audit.list().map((r) => r.action)).toContain('kb.ask')
  })

  // The envelope is awaited: a refusal from it must end the stream before any answer is generated,
  // not surface later as an unhandled rejection while the answer streams anyway.
  it('askStream: a rejected governance envelope ends the stream before any answer event', async () => {
    const identity = auth.authenticate('tok-wang')
    jest.spyOn(governance, 'govern').mockRejectedValueOnce(new Error('envelope refused'))
    const events: AnswerEvent[] = []
    await expect(
      (async () => {
        for await (const e of controller.askStream(identity, 'sepa', { limit: 3 })) events.push(e)
      })(),
    ).rejects.toThrow('envelope refused')
    expect(events).toEqual([])
  })

  it('ask (HTTP/SSE): rejects an unauthenticated caller before streaming', async () => {
    const res = {
      set: () => res,
      write: () => true,
      end: () => undefined,
    } as unknown as import('express').Response
    await expect(controller.ask({ question: 'sepa' }, undefined, res)).rejects.toThrow(
      UnauthorizedException,
    )
  })

  it('GET /plugin-kbs returns the CLI-capable registrations (display fields only)', async () => {
    expect(await controller.pluginKbs(TOKEN)).toEqual([
      { id: 'pk', label: 'Paradise Knowledge', modes: ['ingested', 'cli'] },
    ])
  })

  it('ask routes to the CLI answer service when cliMode + kb are set (tiered generator NOT called)', async () => {
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const cliGenerate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text: 'CLI-MARKER' }
      yield { type: 'done' }
    })
    const c = build(null, {
      generator: { generate } as unknown as KbAnswerGenerator,
      cliAnswer: cliAnswerDouble(cliGenerate as never),
    })
    const res = fakeRes()
    await c.ask({ question: 'q', kb: 'pk', cliMode: true, threadId: 't1' }, TOKEN, res)
    expect(res.body).toContain('"text":"CLI-MARKER"')
    expect(cliGenerate).toHaveBeenCalledWith(
      'q',
      'wang',
      'pk',
      't1',
      undefined,
      expect.any(AbortSignal),
    )
    expect(generate).not.toHaveBeenCalled()
  })

  it('aborts the CLI stream when the SSE connection closes (kills the spawned child)', async () => {
    let captured: AbortSignal | undefined
    const cliGenerate = jest.fn(async function* (...args: unknown[]): AsyncIterable<AnswerEvent> {
      captured = args[5] as AbortSignal | undefined
      yield { type: 'token', text: 'x' }
      yield { type: 'done' }
    })
    const c = build(null, { cliAnswer: cliAnswerDouble(cliGenerate as never) })
    const res = fakeRes()
    await c.ask({ question: 'q', kb: 'pk', cliMode: true }, TOKEN, res)
    expect(captured).toBeInstanceOf(AbortSignal)
    expect(captured?.aborted).toBe(false)
    res.triggerClose()
    expect(captured?.aborted).toBe(true)
  })

  // Human ruling 2026-08-04. Four assertions, each covering one thing; drop any one and the fix is still half done:
  //  (1) 400 rather than 500 -- an argument error must let the caller tell that they got it wrong, not the server;
  //  (2) not one SSE header was sent -- the refusal has to precede the promise of a 200, or it degrades into a frame inside the stream;
  //  (3) not one byte was written;
  //  (4) neither generator was called -- the main corpus was never read at all.
  it('ask REFUSES an unserviceable kb with 400, before the SSE response is committed', async () => {
    const cliGenerate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const c = build(null, {
      generator: { generate } as unknown as KbAnswerGenerator,
      cliAnswer: cliAnswerDouble(cliGenerate as never),
    })
    const res = fakeRes()
    const err = (await c
      .ask({ question: 'q', kb: 'nope', cliMode: true }, TOKEN, res)
      .catch((e: unknown) => e)) as BadRequestException
    expect(err).toBeInstanceOf(BadRequestException)
    expect(err.message).toContain('unknown plugin KB "nope"')
    expect(res.headers).toEqual({})
    expect(res.body).toBe('')
    expect(cliGenerate).not.toHaveBeenCalled()
    // And it did **not** quietly divert to route A: the main corpus's generator was not called either.
    expect(generate).not.toHaveBeenCalled()
  })

  // A missing claude binary is the server missing something, not the caller writing a bad argument -- 503, and that
  // sentence is addressed to operations. Keeping the two status codes apart is what saves operations and the caller from having to rule each other out first.
  it('ask answers 503 (not 400) when the server cannot run the CLI at all', async () => {
    const cliGenerate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const c = build(null, { cliAnswer: cliAnswerDouble(cliGenerate as never, () => null) })
    const res = fakeRes()
    const err = (await c
      .ask({ question: 'q', kb: 'pk', cliMode: true }, TOKEN, res)
      .catch((e: unknown) => e)) as ServiceUnavailableException
    expect(err).toBeInstanceOf(ServiceUnavailableException)
    expect(err).not.toBeInstanceOf(BadRequestException)
    expect(err.message).toContain('claude binary was not found')
    expect(res.headers).toEqual({})
    expect(res.body).toBe('')
    expect(cliGenerate).not.toHaveBeenCalled()
  })

  describe('under KB_ANSWER_PROVIDER=opencode', () => {
    const prev = process.env.KB_ANSWER_PROVIDER
    beforeEach(() => {
      process.env.KB_ANSWER_PROVIDER = 'opencode'
    })
    afterEach(() => {
      if (prev === undefined) delete process.env.KB_ANSWER_PROVIDER
      else process.env.KB_ANSWER_PROVIDER = prev
    })

    it('a cliMode ask answers 503 naming opencode, with nothing substituted', async () => {
      const real = new PluginKbCliAnswerService(PK_REGISTRY, () => '/usr/bin/claude')
      const c = build(null, { cliAnswer: real as never })
      const res = fakeRes()
      const err = (await c
        .ask({ question: 'q', kb: 'pk', cliMode: true }, TOKEN, res)
        .catch((e: unknown) => e)) as ServiceUnavailableException
      expect(err).toBeInstanceOf(ServiceUnavailableException)
      expect(err.message).toContain('opencode')
      expect(res.body).toBe('')
    })

    it('GET /plugin-kbs offers no CLI registration', async () => {
      expect(await controller.pluginKbs(TOKEN)).toEqual([])
    })
  })

  // The refusal has to be left in the audit. Recorded as `ok`, whoever reads the audit later sees "it was asked and
  // it succeeded" -- the same lie as a silent substitution.
  it('ask audits the refusal as an error naming the bad kb id, not an ok', async () => {
    const c = build(null, { cliAnswer: cliAnswerDouble() })
    await c
      .ask({ question: 'sepa', kb: 'nope', cliMode: true }, TOKEN, fakeRes())
      .catch(() => undefined)
    const entry = audit.list().find((e) => e.action === 'kb.ask')
    expect(entry?.outcome).toBe('error')
    expect(entry?.actor).toBe('wang')
    expect((entry?.detail as { message?: string } | undefined)?.message).toContain(
      'unknown plugin KB "nope"',
    )
  })

  // The healthy path's audit must not be changed by this change: a successful route B is still **one** kb.ask / outcome ok.
  it('ask still audits one successful kb.ask for a healthy route-B answer', async () => {
    const c = build(null, {
      cliAnswer: cliAnswerDouble(
        jest.fn(async function* (): AsyncIterable<AnswerEvent> {
          yield { type: 'done' }
        }) as never,
      ),
    })
    await c.ask({ question: 'sepa', kb: 'pk', cliMode: true }, TOKEN, fakeRes())
    const entries = audit.list().filter((e) => e.action === 'kb.ask')
    expect(entries).toHaveLength(1)
    expect(entries[0].outcome).toBe('ok')
  })

  // The fourth condition of the same ruling. The old routing criterion was `cliMode && kb`: pass `cliMode: true`
  // without `kb` and the request fell out of that && and answered **silently** from the main corpus via route A --
  // the same lie as "unregistered kb id" and "no claude binary", just never named by the ruling. The UI cannot reach
  // here (the store only ever sends it together with selectedKb), but calling the API directly can. The assertions
  // line up one for one with the two refusals above: 400, not a header sent, not a byte written, neither generator called.
  it.each([undefined, '', '   '])(
    'ask REFUSES cliMode with kb=%p instead of silently answering from the main corpus',
    async (kb) => {
      const cliGenerate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'done' }
      })
      const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'done' }
      })
      const c = build(null, {
        generator: { generate } as unknown as KbAnswerGenerator,
        cliAnswer: cliAnswerDouble(cliGenerate as never),
      })
      const res = fakeRes()
      const err = (await c
        .ask({ question: 'q', kb, cliMode: true }, TOKEN, res)
        .catch((e: unknown) => e)) as BadRequestException

      expect(err).toBeInstanceOf(BadRequestException)
      // Name which argument is wrong and hand over what could have been asked instead -- the same treatment as the unregistered kb id refusal.
      expect(err.message).toContain('cliMode was requested without a "kb"')
      expect(err.message).toContain('CLI mode is available for: pk')
      expect(res.headers).toEqual({})
      expect(res.body).toBe('')
      expect(cliGenerate).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    },
  )

  // An empty question used to run all the way into `multiQuerySearch` and dereference `results[0].asOf` on empty
  // variants -- by which point the SSE headers were already out, the 200 already promised, and the caller received a
  // broken stream. Same set of assertions as the refusals above: 400, not a header sent, not a byte written, the
  // generator not called. Both routes refuse, route B included -- an empty question is a caller argument error regardless of which knowledge base they meant to ask.
  it.each([
    ['route A', {} as { kb?: string; cliMode?: boolean }],
    ['route B', { kb: 'pk', cliMode: true }],
  ])(
    'ask REFUSES a blank question on %s, before the SSE response is committed',
    async (_, extra) => {
      const cliGenerate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'done' }
      })
      const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'done' }
      })
      const c = build(null, {
        generator: { generate } as unknown as KbAnswerGenerator,
        cliAnswer: cliAnswerDouble(cliGenerate as never),
      })
      const res = fakeRes()
      const err = (await c
        .ask({ question: '   ', ...extra }, TOKEN, res)
        .catch((e: unknown) => e)) as BadRequestException

      expect(err).toBeInstanceOf(BadRequestException)
      expect(err.message).toContain('question')
      expect(res.headers).toEqual({})
      expect(res.body).toBe('')
      expect(generate).not.toHaveBeenCalled()
      expect(cliGenerate).not.toHaveBeenCalled()
    },
  )

  it('ask REFUSES a missing question the same way it refuses a blank one', async () => {
    const res = fakeRes()
    await expect(controller.ask({}, TOKEN, res)).rejects.toThrow(BadRequestException)
    expect(res.headers).toEqual({})
  })

  // The other half of refusing: **do not over-refuse**. A one-character question is a legal question (a single Han
  // character can be a complete search term), and it used to hit the same TypeError as an empty one, so "no longer 500" needs its own assertion on this side.
  it('ask answers a one-character question, and it is short rather than blank', async () => {
    const res = fakeRes()
    await controller.ask({ question: 'Ж' }, TOKEN, res)
    expect(res.headers['Content-Type']).toBe('text/event-stream')
    expect(res.body).toContain('"type":"done"')
  })

  it('ask audits the missing-kb refusal as an error too, not as an ok answer', async () => {
    const c = build(null, { cliAnswer: cliAnswerDouble() })
    await c.ask({ question: 'sepa', cliMode: true }, TOKEN, fakeRes()).catch(() => undefined)
    const entries = audit.list().filter((e) => e.action === 'kb.ask')
    expect(entries).toHaveLength(1)
    expect(entries[0].outcome).toBe('error')
    expect((entries[0].detail as { message?: string } | undefined)?.message).toContain(
      'cliMode was requested without a "kb"',
    )
  })

  it('ask uses the tiered generator when cliMode is absent (old clients unaffected)', async () => {
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    const res = fakeRes()
    await c.ask({ question: 'q' }, TOKEN, res)
    expect(generate).toHaveBeenCalled()
  })

  // codeSearch admin gate (spec §4): the backend must check independently, never trust a hidden
  // frontend toggle. Rejected before any SSE header goes out: once the 200 is committed the only
  // thing left to say is a frame inside the stream, and a frame is not a rejection.
  it('a non-admin sending codeSearch=true -> 403, and no stream is opened', async () => {
    const c = build(null)
    const res = fakeRes()
    await expect(
      c.ask({ question: 'q', codeSearch: true }, NON_ADMIN_BEARER, res),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(res.headers).toEqual({})
    expect(res.body).toBe('')
  })

  it('an admin sending codeSearch=true -> passed through to the generator', async () => {
    const seen: unknown[] = []
    const generate = (_q: string, _u: string, opts?: unknown) => {
      seen.push(opts)
      return (async function* () {
        yield { type: 'done' as const }
      })()
    }
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    await c.ask({ question: 'q', codeSearch: true }, ADMIN_BEARER, fakeRes())
    expect(seen[0]).toMatchObject({ codeSearch: true })
  })

  it('when nobody sends codeSearch, the passed-through opts carry false -- off by default', async () => {
    const seen: unknown[] = []
    const generate = (_q: string, _u: string, opts?: unknown) => {
      seen.push(opts)
      return (async function* () {
        yield { type: 'done' as const }
      })()
    }
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    await c.ask({ question: 'q' }, ADMIN_BEARER, fakeRes())
    expect(seen[0]).toMatchObject({ codeSearch: false })
  })

  // The retrieval caveat has to survive the last hop too: the SSE transport is where an unattended
  // harness actually reads it, and a frame that never reaches the wire is the same as no signal
  // (design 2026-08-04 §6.1, human ruling 2026-08-04). It rides the normal event channel, no status
  // code changes, no error, because a degraded retrieval still produces an answer.
  it('ask (HTTP/SSE): writes the degraded event as its own frame, ahead of the answer', async () => {
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'degraded', reason: 'embedder-unavailable' }
      yield { type: 'token', text: 'nothing found' }
      yield { type: 'done' }
    })
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    const res = fakeRes()
    await c.ask({ question: 'sepa' }, TOKEN, res)
    const frames = res.body
      .split('\n\n')
      .filter((f) => f.startsWith('data: '))
      .map((f) => JSON.parse(f.slice('data: '.length)) as AnswerEvent)
    expect(frames[0]).toEqual({ type: 'degraded', reason: 'embedder-unavailable' })
    expect(frames.at(-1)).toEqual({ type: 'done' })
  })

  it('audits every governed read (REQ-0021 trace)', async () => {
    await controller.tree(TOKEN)
    await controller.document('confluence:billing/sepa-mandate', TOKEN)
    const actions = audit.list().map((r) => r.action)
    expect(actions).toContain('kb.browse')
    expect(actions).toContain('kb.read')
    expect(audit.list().every((r) => r.actor === 'wang')).toBe(true)
  })

  it('POST refresh triggers the queue as a governed, audited write (merged=false first)', async () => {
    const first = await controller.refresh(TOKEN)
    expect(first.merged).toBe(false)
    expect(first.asOf).toBeTruthy()
    expect(audit.list().map((r) => r.action)).toContain('kb.refresh')
    // wait for the queued run to complete (cooldown 0)
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
    expect(refreshRuns).toBe(1)
  })

  it('a second refresh while one is queued/running merges', async () => {
    const first = await controller.refresh(TOKEN)
    const second = await controller.refresh(TOKEN)
    expect(first.merged).toBe(false)
    expect(second.merged).toBe(true)
  })

  it('GET refresh/status reports state and asOf without write-gating', async () => {
    const status = await controller.refreshStatus(TOKEN)
    expect(status.state).toBe('idle')
    expect(status.asOf).toBe(index.asOf())
    expect(audit.list().map((r) => r.action)).toContain('kb.refresh.status')
  })

  // End-to-end for the wipe guard's programmatic channel (design 2026-08-04 §6.1). A refused full pull
  // leaves created/updated/tombstoned all zero, so without `refusals` on this response the refresh is
  // indistinguishable from "nothing to do", the silence the guard exists to break. Driven through a
  // real RefreshQueue and the real controller, so nothing between the ingestor and the wire may
  // reconstruct the report and drop the field.
  it('GET refresh/status surfaces the last run’s wipe refusals', async () => {
    const refused: IngestionReport = {
      created: 0,
      updated: 0,
      skipped: 0,
      tombstoned: 0,
      indexVersion: 7,
      embedDeferred: 0,
      refusals: [
        {
          sources: ['confluence'],
          liveDocuments: 2,
          rolledBack: 3,
          explicitlyTombstoned: 0,
          outOfScopeUpdates: 0,
        },
      ],
    }
    queue = new RefreshQueue(async () => refused, 0)
    const ctrl = build(async () => 'перевод')
    await ctrl.refresh(TOKEN)
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))

    const status = await ctrl.refreshStatus(TOKEN)
    expect(status.lastReport).toEqual(refused)
    expect(status.lastError).toBeNull()
  })

  // Same argument as the refusals test above, for the other silent-corpus-damage channel: an embedder
  // outage defers documents, which leaves created/updated/tombstoned all zero. Without `embedDeferred`
  // on this response, "the embedder is down and the corpus is stale" is indistinguishable from
  // "nothing to do", and unlike a refusal it is not even an ERROR an operator might notice.
  it('GET refresh/status surfaces the last run’s deferred-embedding count', async () => {
    const deferred: IngestionReport = {
      created: 1,
      updated: 0,
      skipped: 0,
      tombstoned: 0,
      indexVersion: 9,
      embedDeferred: 4,
      refusals: [],
    }
    queue = new RefreshQueue(async () => deferred, 0)
    const ctrl = build(async () => 'перевод')
    await ctrl.refresh(TOKEN)
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))

    const status = await ctrl.refreshStatus(TOKEN)
    expect(status.lastReport).toEqual(deferred)
    expect(status.lastReport?.embedDeferred).toBe(4)
  })

  it('refresh rejects an unauthenticated caller before any work', () => {
    expect(() => controller.refresh(undefined)).toThrow(UnauthorizedException)
    expect(refreshRuns).toBe(0)
  })

  it('serves a translated body with ai-generated provenance and audits kb.translate', async () => {
    const result = await controller.translation('confluence:billing/sepa-mandate', 'zh', TOKEN)
    expect(result).toMatchObject({ body: 'перевод', provenance: 'ai-generated', lang: 'zh' })
    expect(audit.list().map((r) => r.action)).toContain('kb.translate')
  })

  it('400s an unsupported translation language', async () => {
    await expect(
      controller.translation('confluence:billing/sepa-mandate', 'fr', TOKEN),
    ).rejects.toThrow('Unsupported translation language')
  })

  it('404s a translation request for an unknown document', async () => {
    await expect(controller.translation('gitlab:missing', 'zh', TOKEN)).rejects.toThrow(
      NotFoundException,
    )
  })

  it('503s when no translation model is configured', async () => {
    const noModel = build(null)
    await expect(
      noModel.translation('confluence:billing/sepa-mandate', 'zh', TOKEN),
    ).rejects.toThrow('No translation model configured')
  })
  // The HTTP search takes the same bound as the gateway tool's kb.search. A negative limit used to
  // reach the store as a negative SQL LIMIT, and a huge one set the retrieval depth.
  it.each(['-5', '0', '31', '1000000', '5abc', 'abc'])(
    'search refuses limit=%s with a 400 before any retrieval',
    (limit) => {
      const searchKb = jest.spyOn(read, 'searchKb')
      expect(() => controller.search('sepa', limit, TOKEN)).toThrow(BadRequestException)
      expect(searchKb).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['an absent limit', undefined, undefined],
    ['a blank limit', '', undefined],
    ['the largest allowed limit', '30', 30],
    ['a small limit', '2', 2],
  ])('search accepts %s', async (_, limit, expected) => {
    const searchKb = jest.spyOn(read, 'searchKb')
    await controller.search('sepa', limit, TOKEN)
    expect(searchKb).toHaveBeenCalledWith('sepa', 'wang', expected)
  })

  // Route A: a client that disconnects mid-answer stops the generator, it does not run on into a
  // dead socket. Route B has its abort signal; route A leaves the loop, which closes the chain.
  it('ask route A stops pulling answer events once the client disconnects', async () => {
    let pulled = 0
    let closedEarly = false
    const res = fakeRes()
    const generate = async function* (): AsyncIterable<AnswerEvent> {
      try {
        for (let i = 0; i < 100; i++) {
          pulled++
          if (i === 1) res.triggerClose()
          yield { type: 'token', text: `t${i}` }
        }
      } finally {
        closedEarly = pulled < 100
      }
    }
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    await c.ask({ question: 'q' }, TOKEN, res)
    expect(closedEarly).toBe(true)
    expect(pulled).toBe(2)
    expect(res.body).toContain('t0')
    expect(res.body).not.toContain('t1')
  })

  // Follow-up turns: the conversation history is held by the caller and sent along each time (the backend stores no conversation); this only hands it to the generator.
  it('ask hands history to the generator, which is what lets the agentic loop pick up the previous turn', async () => {
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    const history = [{ question: 'q0', answer: 'a0' }]

    await c.ask({ question: 'q1', limit: 3, history }, TOKEN, fakeRes())

    expect(generate).toHaveBeenCalledWith(
      'q1',
      expect.any(String),
      expect.objectContaining({ history }),
    )
  })

  // A malformed shape is a 400, **before any SSE header** -- the same reason as an empty question: once a header is
  // out it is a 200, and all that remains to say is a frame inside the stream, which is not a refusal. Silently
  // ignoring it is worse: the caller believes they are asking a follow-up while the backend answers every turn from scratch, and neither side knows where the context was lost.
  it.each([
    ['not an array', 'nope'],
    ['an element is not an object', [null]],
    ['question missing', [{ answer: 'a' }]],
    ['answer is not a string', [{ question: 'q', answer: 42 }]],
  ])('ask refuses a malformed history (%s) without sending a single header', async (_, history) => {
    const generate = jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'done' }
    })
    const c = build(null, { generator: { generate } as unknown as KbAnswerGenerator })
    const res = fakeRes()

    const err = (await c
      .ask({ question: 'q', history } as never, TOKEN, res)
      .catch((e: unknown) => e)) as BadRequestException

    expect(err).toBeInstanceOf(BadRequestException)
    expect(err.message).toContain('history')
    expect(res.headers).toEqual({})
    expect(res.body).toBe('')
    expect(generate).not.toHaveBeenCalled()
  })

  // `UC-KNOW-9`, second scenario: "Given a session hook that needs a memory page / When the hook
  // runs / Then the hook reads the page over the workbench interface / And the hook holds no
  // credential of its own" (know-knowledge-and-context-architecture.md:245-250). What these tests
  // pin is the ABSENCE: the only credential in the request is the caller's own bearer, and the wiki
  // secret stays on the server (plan decision 1).
  describe('GET /memory, the read a session hook makes', () => {
    it('rejects an unauthenticated hook before any read', () => {
      expect(() => controller.memory('general-wiki', 'memory.md', undefined)).toThrow(
        UnauthorizedException,
      )
    })

    it('serves the page with its layer to a caller holding nothing but its own bearer', async () => {
      await seedWikiPage(store, 'general-wiki', 'memory.md', '# Memory\n\nSEPA is a mandate.\n')

      expect(await controller.memory('general-wiki', 'memory.md', TOKEN)).toEqual({
        wiki: 'general-wiki',
        page: 'memory.md',
        // From the PATH by `layer.ts` and never from the page's own front matter: the general
        // wiki's `memory.md` is L1 (`layer.ts:65-69`).
        layer: 'L1',
        content: '# Memory\n\nSEPA is a mandate.\n',
      })
      expect(audit.list().map((r) => r.action)).toContain('kb.memory')
    })

    it('reads the page of the wiki that was asked for, not the same page of another wiki', async () => {
      await seedWikiPage(store, 'general-wiki', 'memory.md', 'general memory')
      await seedWikiPage(store, 'projects/sampleapp', 'memory.md', 'project memory')

      const project = await controller.memory('projects/sampleapp', 'memory.md', TOKEN)
      expect(project.content).toBe('project memory')
      // A project wiki's memory page is that project's L2 rather than the general L1
      // (`layer.ts:65-69`), which is the answer the forced confirmation of `UC-KNOW-12` depends on.
      expect(project.layer).toBe('L2')
    })

    // No source reader ingests a wiki yet, so this is the honest state of the route today: it 404s
    // until one does. A blank parameter takes the same exit rather than a special one, because
    // `wiki:<wiki>` and `wiki:<wiki>/` name no page (`write-corpus.ts`'s `pageOfWikiDocumentId`).
    it.each([
      ['a page no reader has ingested', 'general-wiki', 'memory.md'],
      ['a blank page', 'general-wiki', ''],
      ['a blank wiki', '', 'memory.md'],
      ['neither', undefined, undefined],
    ])('404s %s', async (_name, wiki, page) => {
      await expect(controller.memory(wiki, page, TOKEN)).rejects.toThrow(NotFoundException)
    })

    it('never serves a tombstoned page', async () => {
      await seedWikiPage(store, 'general-wiki', 'memory.md', 'gone soon')
      await store.tombstone(wikiDocumentId('general-wiki', 'memory.md'), '2026-09-09T01:00:00.000Z')

      await expect(controller.memory('general-wiki', 'memory.md', TOKEN)).rejects.toThrow(
        NotFoundException,
      )
    })
  })
})
