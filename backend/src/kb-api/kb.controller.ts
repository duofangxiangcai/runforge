import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common'
import type { Response } from 'express'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { GovernanceService } from '../core/governance/governance.service'
import type { KbStore } from '../core/kb/kb-store'
import { KbReadService } from '../core/kb/kb-read.service'
import {
  ANSWER_GENERATOR,
  KB_STORE,
  PLUGIN_KB_CLI_ANSWER,
  PLUGIN_KB_REGISTRY,
} from '../core/kb/kb.module'
import { hasSearchableQuestion } from '../core/kb/multi-query'
import { MAX_SEARCH_LIMIT } from '../gateway/mcp/mcp-tool-schemas'
import { RefreshQueue } from '../core/kb/refresh-queue'
import { TranslationService, TranslationUnavailableError } from '../core/kb/translation.service'
import { WRITE_CORPUS, type WriteCorpusPort } from '../core/kb/write/write-corpus'
import type {
  AnswerEvent,
  AskHistoryTurn,
  KbAnswerGenerator,
  KbAskOptions,
} from '../core/kb/answer/answer.types'
import {
  PluginKbCliRefusedError,
  PluginKbCliUnavailableError,
} from '../core/kb/answer/plugin-kb-cli-answer.service'
import type { PluginKbCliAnswerService } from '../core/kb/answer/plugin-kb-cli-answer.service'
import type { PluginKb } from '../core/kb/plugin-kb-config'
import type { Identity } from '../core/governance/identity'
import { Access } from '../core/governance/access.decorator'

// The KB **BFF** (DESIGN-0003 §Backend: "a thin `apps/kb` BFF, read-only, governed/audited by the
// envelope"). It serves the reader page + assistant: `browse · getDocument · search · resolveCitation`
// over the shared `core/kb` read contract. Every request authenticates at the front of the governance
// envelope (a valid token → the authoritative principal; unauthenticated → 401 before any read) and
// each read runs through `GovernanceService.govern()` so it produces one audit entry (REQ-0021).
//
// **The reads live here and the write path lives next door.** `kb-write.controller.ts` is the gate
// of `WP-39.6`, and every write to a wiki goes through it: a draft in a server-held workspace, the
// mechanical checks, the doc review, the forced human confirmation of `UC-KNOW-12`, and a signed
// grant that covers one write (`UC-KNOW-9`). No route in THIS file writes anything, and no other
// path into a wiki is a path at all: a direct push and a raw wiki edit are bypasses closed by a
// permission rather than by code (know-knowledge-and-context-architecture.md:233-236), and
// `kb-events.controller.ts` is the backstop that reports whatever still lands without a grant.
// (This header said "read-only, there is no write/delete path" until `WP-39.6`; a declaration that
// contradicts the module it sits in is worse than none, which is why correcting it is its own task
// in that plan rather than a footnote to another one.)
@Controller('kb')
export class KbController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly kb: KbReadService,
    @Inject(ANSWER_GENERATOR) private readonly generator: KbAnswerGenerator,
    private readonly refreshQueue: RefreshQueue,
    @Inject(KB_STORE) private readonly store: KbStore,
    private readonly translations: TranslationService,
    @Inject(PLUGIN_KB_CLI_ANSWER) private readonly cliAnswer: PluginKbCliAnswerService,
    @Inject(PLUGIN_KB_REGISTRY) private readonly pluginKbRegistry: PluginKb[],
    // The wiki-page reader the write path already owns, injected rather than re-derived: a second
    // spelling of a wiki page's document id would make this route answer with a page the gate never
    // judged, and the id is built from the (wiki, path) pair for exactly that reason
    // (`write-corpus.ts`'s `wikiDocumentId`).
    @Inject(WRITE_CORPUS) private readonly wikiPages: WriteCorpusPort,
  ) {}

  // Manual refresh (spec 2026-06-10-kb-permissions-incremental-refresh §6). A governed bounded
  // write: who pressed it is audited; the button is the permission-revocation escape hatch, so it
  // must be traceable. Coalescing lives in the queue; `merged` tells the caller their trigger
  // joined an existing run (the UI says so instead of pretending a new one started).
  @Access('authenticated')
  @Post('refresh')
  refresh(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern({ identity, action: 'kb.refresh', write: true }, async () => {
      const { merged, status } = this.refreshQueue.trigger()
      return { merged, ...status, asOf: await this.store.asOf() }
    })
  }

  // Refresh state for the UI (polled only while queued/running). Audited as a read.
  @Get('refresh/status')
  refreshStatus(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'kb.refresh.status', undefined, async () => ({
      ...this.refreshQueue.status(),
      asOf: await this.store.asOf(),
    }))
  }

  // The browse tree (source → document). Audited as a `kb.browse` read.
  @Get('tree')
  tree(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'kb.browse', undefined, () => this.kb.browse(identity.username))
  }

  // Hybrid, cited search. Audited as a `kb.search` read (same contract the gateway tool serves).
  @Get('search')
  search(
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const top = KbController.parseSearchLimit(limit)
    return this.read(identity, 'kb.search', q, () =>
      this.kb.searchKb(q ?? '', identity.username, top),
    )
  }

  // The same bound the gateway tool declares for kb.search (`MAX_SEARCH_LIMIT`, whose comment has the
  // reasoning): a negative limit reached the store as a negative SQL LIMIT, a huge one set the
  // retrieval depth and the rerank work. Refused rather than clamped, as the MCP edge refuses it, so
  // a caller bug is not answered as if it were a real result set. Absent or blank keeps the default.
  private static parseSearchLimit(limit: string | undefined): number | undefined {
    if (limit === undefined || limit.trim() === '') {
      return undefined
    }
    const top = /^\d+$/.test(limit.trim()) ? Number(limit.trim()) : Number.NaN
    if (!Number.isInteger(top) || top < 1 || top > MAX_SEARCH_LIMIT) {
      throw new BadRequestException(`"limit" must be an integer from 1 to ${MAX_SEARCH_LIMIT}.`)
    }
    return top
  }

  // Resolve a citation to its document + chunk (the assistant's click-through). 404 if it can't be
  // resolved: a non-resolving citation is an error, never an empty render (the grounding guarantee).
  @Get('citation')
  citation(
    @Query('documentId') documentId?: string,
    @Query('anchor') anchor?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'kb.resolve', documentId, async () => {
      const resolved = await this.kb.resolveCitation(
        documentId ?? '',
        anchor ?? '',
        identity.username,
      )
      if (!resolved) {
        throw new NotFoundException(`Citation not resolvable: ${documentId ?? ''}#${anchor ?? ''}`)
      }
      return resolved
    })
  }

  // One wiki page, read by the caller's own identity. `UC-KNOW-9`'s second scenario: "Given a
  // session hook that needs a memory page / When the hook runs / Then the hook reads the page over
  // the workbench interface / And the hook holds no credential of its own"
  // (know-knowledge-and-context-architecture.md:245-250).
  //
  // **The point of this route is what it does NOT need.** The caller authenticates as itself with
  // the same bearer every other read uses, and the wiki credential stays on the server (plan
  // decision 1): the hook holds nothing it could leak, nothing it could push with, and nothing an
  // operator has to rotate on every machine that runs a session. A hook that ran as a shell script
  // would need its own credential and its own client, which is the shape the corpus rules out in
  // the same paragraph (`:233-236`).
  //
  // Audited as a plain `kb.memory` read through the same helper the other reads use, so a session
  // start that injects a memory page leaves the same kind of trace as a person browsing it.
  //
  // **Honest state today: this 404s for every page.** No source reader ingests a wiki yet, so the
  // store holds no `wiki:` document for the lookup to find. The route is here because the write path
  // needs the read side of the same seam to exist, and because a blank parameter takes the same exit
  // as a page nobody has ingested: `wiki:<wiki>` and `wiki:<wiki>/` name no page
  // (`write-corpus.ts`'s `pageOfWikiDocumentId`), so there is no extra refusal to invent for it.
  @Get('memory')
  memory(
    @Query('wiki') wiki?: string,
    @Query('page') page?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'kb.memory', `${wiki ?? ''}/${page ?? ''}`, async () => {
      const found = await this.wikiPages.page(wiki ?? '', page ?? '')
      if (!found) {
        throw new NotFoundException(`Wiki page not found: ${wiki ?? ''}/${page ?? ''}`)
      }
      // The reader calls the page's path `path`; this route's parameter is called `page`, so the
      // response echoes it under the name the caller asked with. The layer comes from the PATH via
      // `layer.ts` and never from the page's own front matter, which is what stops a page declaring
      // itself out of a layer (`write-corpus.ts`'s `KbStoreWriteCorpus.pageOf`).
      return { wiki: found.wiki, page: found.path, layer: found.layer, content: found.content }
    })
  }

  // Lazily AI-translated document body (spec 2026-06-10-kb-ai-translation-cache). `kb.translate` is
  // an egress action: only document content reaches the model, never a caller identity. 404 unknown
  // doc, 400 bad lang, 503 when no model is configured (the UI greys the tab out, never a silent
  // blank). Declared before `documents/:id` so the literal sub-path isn't shadowed.
  @Get('documents/:id/translation')
  async translation(
    @Param('id') id: string,
    @Query('lang') lang?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    if (lang !== 'de' && lang !== 'zh') {
      throw new BadRequestException(`Unsupported translation language: ${lang ?? ''}`)
    }
    return this.governance.govern(
      { identity, action: 'kb.translate', target: `${id}#${lang}` },
      async () => {
        try {
          const result = await this.translations.forDocument(id, lang)
          if (!result) {
            throw new NotFoundException(`Document not found: ${id}`)
          }
          return { ...result, provenance: 'ai-generated' as const }
        } catch (err) {
          if (err instanceof TranslationUnavailableError) {
            throw new ServiceUnavailableException(err.message)
          }
          throw err
        }
      },
    )
  }

  // One document projected into the read contract. 404 on unknown/tombstoned id. Declared last so the
  // literal routes above (`tree`/`search`/`citation`) aren't shadowed by the `:id` param.
  @Get('documents/:id')
  document(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'kb.read', id, async () => {
      const doc = await this.kb.getDocument(id, identity.username)
      if (!doc) {
        throw new NotFoundException(`Document not found: ${id}`)
      }
      return doc
    })
  }

  // Grounded RAG answer (spec §3, design 2026-07-14 §2.2): audit as a kb.ask EGRESS read, then delegate
  // entirely to the KbAnswerGenerator seam: it owns its own retrieval now (fast path vs. agentic
  // escalation), so this method no longer builds chunks itself.
  async *askStream(
    identity: Identity,
    question: string,
    opts?: KbAskOptions,
  ): AsyncIterable<AnswerEvent> {
    // Awaited: a refusal from the envelope ends the stream here, instead of becoming an unhandled
    // rejection (which takes the process down) while the answer streams regardless.
    await this.governance.govern({ identity, action: 'kb.ask', target: question }, () => true)
    yield* this.generator.generate(question ?? '', identity.username, opts)
  }

  // The CLI-capable plugin-KB registrations, for the frontend dropdown (design 2026-07-15 §8). Governed
  // as a lightweight read; returns only display-safe fields (never repoPath).
  @Get('plugin-kbs')
  pluginKbs(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    // Under KB_ANSWER_PROVIDER=opencode route B is unavailable (requireCliRoute answers 503), so the
    // dropdown is offered nothing rather than a KB that cannot be asked.
    return this.read(identity, 'kb.pluginKbs', undefined, () =>
      this.pluginKbRegistry
        .filter((k) => k.modes.includes('cli') && process.env.KB_ANSWER_PROVIDER !== 'opencode')
        .map((k) => ({ id: k.id, label: k.label, modes: k.modes })),
    )
  }

  // SSE transport for askStream. Authentication runs synchronously up-front so a 401 is returned
  // before any stream/200 begins. The frontend reads this with fetch + ReadableStream (it carries a
  // bearer, which EventSource cannot). Route B: when the caller asks for CLI mode against a registered
  // plugin-KB, the stream comes from the native pk CLI (which govern-audits here, mirroring askStream's
  // own audit); otherwise the existing tiered path (askStream) runs unchanged. Anything route B cannot
  // serve is **refused before the stream starts** (human ruling 2026-08-04): 400 for a kb id the
  // caller got wrong, 503 for a CLI this server cannot run, never an answer from the main corpus
  // dressed up as the plugin-KB's.
  @Access('service-checked', 'the codeSearch option is admin-only, checked in the handler')
  @Post('ask')
  async ask(
    @Body()
    body: {
      question?: string
      limit?: number
      deepSearch?: boolean
      kb?: string
      cliMode?: boolean
      threadId?: string
      codeSearch?: boolean
      // `unknown`, not `AskHistoryTurn[]`: it comes from the HTTP request body, and declaring it as
      // any type doesn't make it **be** that type. `parseHistory` below is the only judge; the
      // narrowing happens there.
      history?: unknown
    },
    @Headers('authorization') authorization: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const question = typeof body?.question === 'string' ? body.question : ''
    const limit = typeof body?.limit === 'number' ? body.limit : undefined
    const deepSearch = body?.deepSearch === true
    const kb = typeof body?.kb === 'string' ? body.kb : undefined
    const cliMode = body?.cliMode === true
    const threadId = typeof body?.threadId === 'string' ? body.threadId : undefined

    // An empty question ends here (**the same for both routes**) and before the governance envelope
    // or any SSE header. It used to fall all the way through to `multiQuerySearch`, dereferencing
    // `results[0].asOf` on an empty variant array: by then the 200 had already been promised, and the
    // caller got a broken stream instead of "you're missing a parameter". The criterion is borrowed
    // from the retrieval side itself (`hasSearchableQuestion`), so the boundary is never looser than
    // retrieval's own.
    // Not audited, on the same footing as `translation()`'s 400: a request whose own arguments don't
    // hold together never touched the corpus, so there is no read to record; route B's refusals are
    // audited because they have to say which knowledge base was asked about.
    if (!hasSearchableQuestion(question)) {
      throw new BadRequestException('A question is required: "question" may not be blank.')
    }

    // Validated independently on the backend, **not relying on a hidden frontend toggle** (spec §4).
    // Placed before the stream opens: once the header goes out it's a 200, and all that's left to say
    // is a frame in the stream, and a frame in the stream is not a refusal, the same reasoning as
    // route B's admission check.
    const codeSearch = body?.codeSearch === true
    if (codeSearch && identity.role !== ADMIN_ROLE) {
      throw new ForbiddenException('Code search is restricted to administrators')
    }

    // Also before the stream opens. **Refuse rather than silently ignore**: the caller sends history
    // because it believes it's asking a follow-up question; ignoring it means every turn afterward
    // gets an answer starting from zero, with neither side knowing at which layer the context was
    // dropped.
    const history = KbController.parseHistory(body?.history)

    // `cliMode` alone decides the route, NOT `cliMode && kb`. A missing `kb` used to fall out of this
    // test and silently answer route A over the MAIN corpus: the same substitution the human ruled
    // against for an unknown kb id and for a missing CLI binary, on a fourth condition the ruling did
    // not happen to name. It is now `requireCliRoute`'s refusal (400), thrown before any SSE header.
    if (cliMode) {
      // The whole of route B runs inside the governance envelope now (rather than just firing off a
      // `() => true` bookkeeping entry as before): a refusal has to be audited as `error` with the
      // original wording: recording it as `ok` would leave anyone reviewing the audit log later
      // seeing "asked, succeeded", the same lie as a silent substitution.
      await this.governance.govern({ identity, action: 'kb.ask', target: question }, () =>
        this.streamRouteB(res, question, identity.username, kb, threadId, limit),
      )
    } else {
      await this.streamRouteA(res, identity, question, {
        limit,
        deepSearch,
        codeSearch,
        ...(history ? { history } : {}),
      })
    }
    res.end()
  }

  // Route A: the tiered path (askStream) as SSE frames.
  private async streamRouteA(
    res: Response,
    identity: Identity,
    question: string,
    opts: KbAskOptions,
  ): Promise<void> {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    // A client that navigated away must not keep the generator running to completion. Leaving the
    // loop calls the generator chain's return(), which closes the model stream underneath at its
    // next event; the generators take no abort signal, so this is the stop route A has.
    let disconnected = false
    res.on('close', () => {
      disconnected = true
    })
    for await (const ev of this.askStream(identity, question, opts)) {
      if (disconnected) {
        break
      }
      res.write(`data: ${JSON.stringify(ev)}\n\n`)
    }
  }

  // Route B. The admission check runs **before any SSE header/byte**: once the header goes out it's
  // a 200, and all that's left to say is a frame in the stream, and a frame in the stream is not a
  // refusal, so the caller would still get what looks like a normal answer.
  private async streamRouteB(
    res: Response,
    question: string,
    username: string,
    // Possibly absent: `requireCliRoute` refuses it below rather than the caller pre-checking it.
    kbId: string | undefined,
    threadId: string | undefined,
    limit: number | undefined,
  ): Promise<void> {
    try {
      // The admitted registration's OWN id is what goes on to `generate` (which re-checks it), so the
      // two calls cannot be admitted for one KB and answered from another, and the narrowing is real
      // rather than a cast: `kbId` here is `string | undefined`.
      const { kb } = this.cliAnswer.requireCliRoute(kbId)
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      // Route B spawns a real pk CLI subprocess; kill it if the client disconnects mid-answer so a
      // navigated-away browser can't leave an orphaned child running to completion (the streamer kills
      // the child on abort; this wires the SSE close to that signal, which route A/HTTP doesn't need).
      const abort = new AbortController()
      res.on('close', () => abort.abort())
      for await (const ev of this.cliAnswer.generate(
        question,
        username,
        kb.id,
        threadId,
        limit,
        abort.signal,
      )) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`)
      }
    } catch (err) {
      throw KbController.asHttpError(err)
    }
  }

  // The conversation history carried in the request body, the sole narrowing point. The ceiling
  // (dropping the oldest, truncating overlong answers) is **not here**: that belongs to the replay
  // side (`replayHistory`); this only judges "is this thing the shape it claims to be".
  private static parseHistory(raw: unknown): AskHistoryTurn[] | undefined {
    if (raw === undefined || raw === null) {
      return undefined
    }
    if (!Array.isArray(raw)) {
      throw new BadRequestException('"history" must be an array of { question, answer } turns.')
    }
    return raw.map((turn, i) => {
      const t = turn as { question?: unknown; answer?: unknown } | null
      if (!t || typeof t.question !== 'string' || typeof t.answer !== 'string') {
        throw new BadRequestException(
          `"history"[${i}] must be an object with string "question" and "answer".`,
        )
      }
      return { question: t.question, answer: t.answer }
    })
  }

  // The two refusals map to two status codes because they're meant for **two different people**: 400
  // sends the caller to check their own kb id, 503 sends operators to fix the deployment. Throwing bare
  // just becomes a 500 "server broke", as useless to an unattended caller as a silent substitution,
  // since it still doesn't know what to change. Every other error is thrown as-is, never dressed up as
  // a refusal.
  private static asHttpError(err: unknown): unknown {
    if (err instanceof PluginKbCliRefusedError) {
      return new BadRequestException(err.message)
    }
    if (err instanceof PluginKbCliUnavailableError) {
      return new ServiceUnavailableException(err.message)
    }
    return err
  }

  // Run a read through the governance envelope so it is audited (REQ-0021). Reads aren't bounded-write
  // checked; `govern` still records actor + action + outcome.
  private read<T>(identity: Identity, action: string, target: string | undefined, fn: () => T) {
    return this.governance.govern({ identity, action, target }, fn)
  }
}
