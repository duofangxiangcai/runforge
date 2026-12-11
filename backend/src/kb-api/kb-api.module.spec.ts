import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { AuditStore } from '../core/audit/audit.store'
import { PG_POOL } from '../core/db/database.module'
import { DocReviewAgent } from '../core/docs/review/doc-review.agent'
import { GovernanceService } from '../core/governance/governance.service'
import { KbModule, KB_STORE } from '../core/kb/kb.module'
import type { KbDocument } from '../core/kb/kb-shape'
import type { KbStore } from '../core/kb/kb-store'
import { DOC_REVIEW } from '../core/kb/write/doc-review.port'
import { DRAFT_STORE, InMemoryDraftStore } from '../core/kb/write/draft-store'
import { GitWorkspacePort } from '../core/kb/write/git-workspace'
import { GitlabWikiWriter } from '../core/kb/write/gitlab-wiki-writer'
import { KNOWLEDGE_CACHE } from '../core/kb/write/knowledge-cache.port'
import { FreshnessScanService } from '../core/kb/freshness/freshness-scan.service'
import { NotificationModule } from '../notification/notification.module'
import { FreshnessScanDriver } from './freshness-scan.driver'
import { SessionKnowledgeCache } from '../session/session-knowledge-cache'
import { SessionModule } from '../session/session.module'
import { PostgresDraftStore } from '../core/kb/write/pg-draft-store'
import { DEFAULT_LAYER_RULES, GENERAL_WIKI } from '../core/kb/write/layer'
import { UnavailableWikiWriter, WIKI_WRITER } from '../core/kb/write/wiki-writer.port'
import { WIKI_EVENT_OPTIONS, WikiEventService } from '../core/kb/write/wiki-event.service'
import type { WikiEventOptions } from '../core/kb/write/wiki-event.service'
import { UnavailableWorkspacePort, WRITE_WORKSPACE } from '../core/kb/write/workspace.port'
import {
  KbStoreWriteCorpus,
  WRITE_CORPUS,
  type WriteCorpusPort,
} from '../core/kb/write/write-corpus'
import { WRITE_GATE_OPTIONS, WriteGateService } from '../core/kb/write/write-gate.service'
import type { WriteGateOptions } from '../core/kb/write/write-gate.service'
import { DEFAULT_FEEDBACK_CAP, WRITE_GRANT_TTL_MS } from '../core/kb/write/write-shapes'
import { KbEventsController } from './kb-events.controller'
import { KbController } from './kb.controller'
import { KB_WRITE_ACTIONS, KbWriteController } from './kb-write.controller'
import { Station6DraftsController } from './station6-drafts.controller'
import { KbApiModule } from './kb-api.module'
import { StoModule } from '../edges/sto/sto.module'
import { HacModule } from '../engine/hac/hac.module'
import { KB_WRITE_CONFIG, KbWriteModule, readKbWriteConfig } from '../core/kb/write/kb-write.module'
import type { KbWriteConfig } from '../core/kb/write/kb-write.module'
import { IntegrationSettings } from '../core/settings/integration-settings'
import type { SettingKey } from '../core/settings/integration-settings.catalogue'
import { reloadableState } from '../core/settings/reloadable'
import { draftId } from '../core/kb/write/draft'
import { SingleUseGrants, signWriteGrant } from '../core/kb/write/write-grant'
import type { Draft } from '../core/kb/write/write-shapes'
import type { WikiWriterPort } from '../core/kb/write/write-shapes'

// The write path is bound in `KbWriteModule` and nowhere else, so this file is where a dropped
// provider or a drifted `inject` array becomes visible. Nothing here boots the DI graph, for the
// reason `gateway.module.spec.ts:19-24` states about its own factory: a boot test would need
// `CoreModule` (whose `AuthAccountStore` talks to a real Postgres) and the core `KbModule`, so on a
// machine without a database every assertion would early-return and the wiring would look covered
// while nothing ran. This reads the module's own `@Module` metadata and calls the REAL factories
// with fakes for the two things they inject from outside: `ConfigService` and `KB_STORE`.
//
// What that buys, and it is the whole reason the file exists: today the container cannot construct
// any of `WP-39.6`, because nothing binds it. Every rule below is a configuration rule whose
// failure mode is a gate that looks healthy and refuses nothing, or one that 403s forever.

interface FactoryProvider {
  provide: unknown
  inject?: unknown[]
  useFactory?: (...args: never[]) => unknown
  // `DOC_REVIEW` is bound with `useExisting` rather than a factory (`kb-write.module.ts`'s binding to
  // `DocReviewAgent`), so the helpers below have to recognize this shape too, not only `useFactory`.
  useExisting?: unknown
  useClass?: unknown
}

function providers(): unknown[] {
  return (Reflect.getMetadata('providers', KbWriteModule) ?? []) as unknown[]
}

function factoryFor(token: unknown): FactoryProvider {
  const provider = providers().find(
    (p): p is FactoryProvider =>
      typeof p === 'object' && p !== null && (p as FactoryProvider).provide === token,
  )
  if (
    !provider?.useFactory &&
    provider?.useExisting === undefined &&
    provider?.useClass === undefined
  ) {
    throw new Error(`KbWriteModule declares no factory for ${String(token)}`)
  }
  return provider
}

// The environment as the factories read it. A function rather than an indexed literal, so a key
// nobody set answers undefined instead of failing to compile.
function envOf(env: Record<string, string | undefined>): (key: string) => string | undefined {
  return (key) => env[key]
}

// One stored wiki page, enough for the corpus reader to answer with. The content lives on the
// chunks, because that is where the ingest path puts it (`write-corpus.ts:pageOf` rebuilds the page
// out of them).
function storeWith(id: string, content: string): KbStore {
  const document: KbDocument = {
    id,
    source: 'gitlab',
    url: 'https://gitlab.example.com/wiki',
    title: { de: 'Page', en: 'Page', zh: 'Page' },
    sourceLang: 'en',
    contentHash: 'hash',
    sourceLastModified: '2026-09-09T00:00:00.000Z',
    ingestedAt: '2026-09-09T00:00:00.000Z',
    tombstoned: false,
    chunks: [
      {
        id: `${id}#0`,
        documentId: id,
        anchor: 'Page',
        ordinal: 0,
        content,
        tokens: [],
        embedding: [],
      },
    ],
  }
  return {
    get: async (wanted: string) => (wanted === id ? document : undefined),
    liveDocuments: async () => [document],
  } as unknown as KbStore
}

// A resolver in the shape Nest itself uses: each token is built once and cached, so two consumers
// of one provider get the SAME instance. The cache is not a convenience here, it is the property
// several tests below assert (one layer table, one grant secret).
function container(
  env: Record<string, string | undefined>,
  store: KbStore = {} as KbStore,
  // What the rest of the application provides and this module only injects. `PG_POOL` is the one
  // that decides something here: it is bound globally by `DatabaseModule`, so a deployment with a
  // database has it and a unit test has it only when it says so, which is exactly the switch the
  // draft store's factory reads.
  external: ReadonlyMap<unknown, unknown> = new Map(),
) {
  const cfg = { get: envOf(env) } as unknown as ConfigService
  // The effective integration settings over the same environment; a test reaches it through
  // `resolve(IntegrationSettings)` to save a value the way the settings page does.
  const settings = new IntegrationSettings([], env as NodeJS.ProcessEnv)
  const cache = new Map<unknown, unknown>()
  // `DocReviewAgent` is provided by the imported `DocReviewModule`, not by a factory on
  // `KbWriteModule`, so it is a third external input the same way `ConfigService` and `KB_STORE` are:
  // a fake stands in for what Nest would actually construct there. What these tests check is the
  // wiring -- that `DOC_REVIEW` resolves to THIS instance -- and the agent's own behaviour is
  // `doc-review.agent.spec.ts`'s job.
  const docReviewAgent = {} as DocReviewAgent

  function resolve(token: unknown): unknown {
    // Nest's optional form inside an `inject` array is `{ token, optional: true }` rather than the
    // token itself. It resolves as its token, and one nothing provides answers `undefined` instead
    // of being looked for among this module's own factories, which is what the container does.
    if (typeof token === 'object' && token !== null && 'token' in token) {
      const inner = (token as { token: unknown }).token
      return external.has(inner) ? external.get(inner) : undefined
    }
    if (external.has(token)) {
      return external.get(token)
    }
    if (token === ConfigService) {
      return cfg
    }
    if (token === IntegrationSettings) {
      return settings
    }
    if (token === KB_STORE) {
      return store
    }
    if (token === DocReviewAgent) {
      return docReviewAgent
    }
    if (cache.has(token)) {
      return cache.get(token)
    }
    const provider = factoryFor(token)
    // `useExisting` aliases one token to another rather than building anything itself, so it
    // resolves by following the alias instead of calling a factory that is not there.
    const value =
      provider.useExisting !== undefined
        ? resolve(provider.useExisting)
        : provider.useFactory!(...((provider.inject ?? []).map(resolve) as never[]))
    cache.set(token, value)
    return value
  }

  return resolve
}

// A deployment with the wiki fully configured. The writer's root and the agent workspace root are
// two different trees on purpose: `parseGitlabWikiWriterConfig` refuses an overlap and would answer
// null, which is a legitimate deployment state and not the one these tests want to exercise
// (`gitlab-wiki-writer.ts:108-116`).
const WIKI_ENV: Record<string, string | undefined> = {
  KB_WIKI_BASE_URL: 'https://gitlab.example.com',
  KB_WRITE_WORKSPACE_ROOT: '/srv/kb/agent',
  KB_WIKI_WRITE_ROOT: '/srv/kb/writer',
  KB_WIKI_WRITE_TOKEN: 'a-write-token',
  KB_WRITE_GRANT_SECRET: 'a-grant-secret',
}

describe('KbWriteModule declares the whole write path', () => {
  it.each([
    ['the shared write configuration', KB_WRITE_CONFIG],
    ['the draft store', DRAFT_STORE],
    ['the agent workspace', WRITE_WORKSPACE],
    ['the wiki writer', WIKI_WRITER],
    ['the doc-review port', DOC_REVIEW],
    ['the knowledge caches', KNOWLEDGE_CACHE],
    ['the write corpus reader', WRITE_CORPUS],
    ['the gate options', WRITE_GATE_OPTIONS],
    ['the event options', WIKI_EVENT_OPTIONS],
  ])('binds %s', (_name, token) => {
    expect(() => factoryFor(token)).not.toThrow()
  })

  it('provides the two services that hold the write path together', () => {
    expect(providers()).toContain(WriteGateService)
    expect(providers()).toContain(WikiEventService)
  })

  // `KB_STORE` and `RefreshQueue` are injected from the core module, which is why the write path is
  // bound HERE and not in `core/kb/kb.module.ts`: that file declares `KB_STORE` itself, so a
  // provider registered next to the declaration would be decorated while the module is still
  // initializing.
  it('imports the core KbModule it injects the store and the refresh queue from', () => {
    expect(Reflect.getMetadata('imports', KbWriteModule)).toContain(KbModule)
  })

  // The routes are `KbApiModule`'s, and they reach the write path by importing this module rather
  // than binding any of it a second time.
  it('is imported by KbApiModule, which declares none of the write path itself', () => {
    // StoModule + HacModule: station 6's held drafts are docs PendingItems acted on through HAC.
    expect(Reflect.getMetadata('imports', KbApiModule)).toEqual([
      KbModule,
      KbWriteModule,
      StoModule,
      HacModule,
    ])
    expect(Reflect.getMetadata('providers', KbApiModule)).toEqual([FreshnessScanDriver])
  })

  // The event receiver existed before this package and was registered nowhere, so every delivery
  // from the wiki platform reached a 404 and the backstop of `UC-KNOW-22` never ran.
  it('serves the reads, the write routes, the wiki event receiver and the held station 6 drafts', () => {
    expect(Reflect.getMetadata('controllers', KbApiModule)).toEqual([
      KbController,
      KbWriteController,
      KbEventsController,
      Station6DraftsController,
    ])
  })
})

describe('KbWriteModule, one grant secret for the minting and the verifying side', () => {
  // `gitlab-wiki-writer.ts:98-102` trims this value before it signs a grant with it, so a minter
  // that did not trim would sign under a different key than the writer verifies with, and EVERY
  // grant would come back as `no-grant`. It is read and trimmed in one place and handed to both
  // options objects from there.
  it('gives the gate and the event receiver the identical trimmed string', () => {
    const resolve = container({ ...WIKI_ENV, KB_WRITE_GRANT_SECRET: '  a-grant-secret\n' })
    const gate = resolve(WRITE_GATE_OPTIONS) as WriteGateOptions
    const events = resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions

    expect(gate.grantSecret).toBe('a-grant-secret')
    expect(events.receiptSecret).toBe('a-grant-secret')
    expect(gate.grantSecret).toBe(events.receiptSecret)
  })

  // Undefined and not an empty string, because the two are read differently downstream and only one
  // of them is honest: with `undefined` the gate refuses `writer-unavailable` (the
  // missing-grant-secret branch of `WriteGateService.decide`) and the event service reports that
  // bypass detection is not configured (`wiki-event.service.ts`'s `notConfigured`). An empty secret
  // would sign and verify under an empty key, which `verifyWriteGrant` rejects at the write instead
  // of at the authorize.
  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('leaves both undefined when KB_WRITE_GRANT_SECRET is %s', (_name, secret) => {
    const resolve = container({ ...WIKI_ENV, KB_WRITE_GRANT_SECRET: secret })
    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).grantSecret).toBeUndefined()
    expect((resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions).receiptSecret).toBeUndefined()
  })

  it('carries the grant lifetime on the gate options', () => {
    const resolve = container(WIKI_ENV)
    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).grantTtlMs).toBe(WRITE_GRANT_TTL_MS)
  })
})

describe('KbWriteModule, one layer table', () => {
  // Which layer a page is in decides whether its change is forced to a human confirmation
  // (`UC-KNOW-12`), so two tables would be two answers to that question and the forced confirmation
  // would depend on which consumer was asked. The corpus reader and the gate options are handed the
  // SAME array instance, not two equal ones.
  it('hands the corpus and the gate the same array', () => {
    const resolve = container(WIKI_ENV)
    const config = resolve(KB_WRITE_CONFIG) as KbWriteConfig

    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).layerRules).toBe(config.layerRules)
    // The corpus reader keeps its table private, so the identity is asserted where it is
    // observable: it is handed the shared configuration rather than reading the environment itself,
    // and the test below proves the configured table is the one it answers with.
    expect(factoryFor(WRITE_CORPUS).inject).toEqual([KB_STORE, KB_WRITE_CONFIG])
  })

  it('answers a page in the layer the configured table puts it in', async () => {
    const id = 'wiki:general-wiki/rules/style.md'
    const resolve = container(
      { ...WIKI_ENV, KB_WRITE_LAYER_RULES: '*:rules/=L3' },
      storeWith(id, '# style\n'),
    )
    const corpus = resolve(WRITE_CORPUS) as WriteCorpusPort

    expect((await corpus.page('general-wiki', 'rules/style.md'))?.layer).toBe('L3')
  })

  // The event receiver deliberately carries no table of its own: it derives a landed page's layer
  // through the corpus reader, which already holds the shared one (`wiki-event.service.ts`'s
  // `WikiEventOptions`). A copy on its options would be the second answer this describe block
  // exists to prevent.
  it('gives the event receiver no table of its own, so it reads the corpus reader for a layer', () => {
    const resolve = container(WIKI_ENV)
    // The general wiki and the code roots are on these options and the layer table is not, which is
    // the distinction this case asserts rather than a longer expectation: which wikis a page is
    // compared against and which repositories this deployment reads are properties of the event's
    // run, while which layer a page is in is the corpus reader's answer.
    expect(resolve(WIKI_EVENT_OPTIONS)).toEqual({
      receiptSecret: 'a-grant-secret',
      generalWiki: GENERAL_WIKI,
      // Empty because `WIKI_ENV` configures no `CODE_SEARCH_ROOTS`, which is the state every
      // deployment without one is in and the one that has to keep working.
      codeRoots: [],
      // Empty for the same reason, from `KB_WRITE_EXCUSED_REPOSITORIES`. It belongs beside the roots
      // rather than beside the layer table: which names a deployment has accepted as foreign is a
      // property of its own configuration, not something a corpus reader could answer.
      excusedRepositories: [],
    })
  })

  it('falls back to the default table when KB_WRITE_LAYER_RULES is not configured', () => {
    const resolve = container(WIKI_ENV)
    expect((resolve(KB_WRITE_CONFIG) as KbWriteConfig).layerRules).toBe(DEFAULT_LAYER_RULES)
  })

  it('uses the configured table when there is one', () => {
    const resolve = container({
      ...WIKI_ENV,
      KB_WRITE_LAYER_RULES: 'general-wiki:memory.md=L1,*:rules/=L3',
    })
    expect((resolve(KB_WRITE_CONFIG) as KbWriteConfig).layerRules).toEqual([
      { wiki: 'general-wiki', pathPrefix: 'memory.md', layer: 'L1' },
      { wiki: '*', pathPrefix: 'rules/', layer: 'L3' },
    ])
  })

  it('reads the corpus over the injected store', () => {
    expect(container(WIKI_ENV)(WRITE_CORPUS)).toBeInstanceOf(KbStoreWriteCorpus)
  })
})

describe('KbWriteModule, one general wiki for the gate and the backstop', () => {
  // The general wiki is the SECOND wiki every draft and every landed page is compared against
  // (`write-corpus.ts:comparableWikis`), because the layer architecture puts the general rules and
  // the global memory page in `general-wiki` and each project's own pages in that project's wiki,
  // and a project page that merely restates a general rule is a defect
  // (`docs/knowledge-layers.md`). Two answers here would mean the backstop compared a landed page
  // against a corpus the gate never saw, and it would then clear pages the gate would have refused,
  // which is the one thing "the backstop and not the gate"
  // (know-knowledge-and-context-architecture.md:644-645) forbids.
  it('hands the gate and the event receiver the same configured wiki', () => {
    const resolve = container({ ...WIKI_ENV, KB_WRITE_GENERAL_WIKI: 'workbench-demo/general-wiki' })
    const gate = resolve(WRITE_GATE_OPTIONS) as WriteGateOptions
    const events = resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions

    expect(gate.generalWiki).toBe('workbench-demo/general-wiki')
    expect(events.generalWiki).toBe('workbench-demo/general-wiki')
    expect(gate.generalWiki).toBe(events.generalWiki)
  })

  // THE VARIABLE EXISTS BECAUSE THE DEFAULT IS A TRAP, and this pair of cases is where that is
  // recorded in an assertion rather than only in a comment. `GENERAL_WIKI` is the bare name
  // `general-wiki`, while a deployment addresses a wiki by its path with namespace, which is what
  // `git-workspace.ts` builds `<baseUrl>/<wiki>.wiki.git` from. So the default matches nothing on a
  // deployment like ours, whose general wiki is `workbench-demo/general-wiki`: the cross-wiki read comes
  // back empty and looks exactly like a general wiki nobody has written to.
  it('falls back to the bare GENERAL_WIKI name when the variable is unset', () => {
    const resolve = container(WIKI_ENV)
    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).generalWiki).toBe(GENERAL_WIKI)
    expect((resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions).generalWiki).toBe(GENERAL_WIKI)
    // Which is a bare name and not a namespaced path, stated here so the fallback's limit is part of
    // the record: a deployment that addresses its general wiki with a namespace has to set the
    // variable, and nothing detects that it did not.
    expect(GENERAL_WIKI).not.toContain('/')
  })

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])(
    'falls back when KB_WRITE_GENERAL_WIKI is %s, rather than comparing against no wiki',
    (_name, value) => {
      // An empty wiki name is a third state that matches no stored id and says so nowhere, so it is
      // read as absent, the same way `KB_WRITE_GRANT_SECRET` is.
      const resolve = container({ ...WIKI_ENV, KB_WRITE_GENERAL_WIKI: value })
      expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).generalWiki).toBe(GENERAL_WIKI)
    },
  )

  it('trims the configured wiki, so a stray newline does not name a wiki nothing matches', () => {
    const resolve = container({
      ...WIKI_ENV,
      KB_WRITE_GENERAL_WIKI: '  workbench-demo/general-wiki\n',
    })
    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).generalWiki).toBe(
      'workbench-demo/general-wiki',
    )
  })

  // E6: the general wiki is catalogued, so a page save moves it for the gate and the backstop at
  // the next call, together, without a restart.
  it('follows a page save of KB_WRITE_GENERAL_WIKI in both options objects', () => {
    const resolve = container(WIKI_ENV)
    const gate = resolve(WRITE_GATE_OPTIONS) as WriteGateOptions
    const events = resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions
    save(resolve, 'KB_WRITE_GENERAL_WIKI', 'workbench-demo/general-wiki')
    expect(gate.generalWiki).toBe('workbench-demo/general-wiki')
    expect(events.generalWiki).toBe('workbench-demo/general-wiki')
  })
})

// Saves one value the way the settings page does (the store's row, applied to the settings).
function save(resolve: (token: unknown) => unknown, key: SettingKey, value: string): void {
  ;(resolve(IntegrationSettings) as IntegrationSettings).apply({
    key,
    value,
    updatedAt: '2026-10-21T00:00:00.000Z',
    updatedBy: 'admin',
  })
}

describe('KbWriteModule, bound only when configured and refusing by name otherwise', () => {
  // The deployment that has to keep working: no wiki configuration at all. The module still
  // constructs, and what it binds are the implementations that refuse by name
  // (`workspace.port.ts:35`, `wiki-writer.port.ts:18`) rather than a crash at bootstrap or a mock
  // that pretends a write succeeded.
  it('binds the refusing workspace and writer when the wiki is not configured', () => {
    const resolve = container({})
    expect(resolve(WRITE_WORKSPACE)).toBeInstanceOf(UnavailableWorkspacePort)
    expect(resolve(WIKI_WRITER)).toBeInstanceOf(UnavailableWikiWriter)
    expect(resolve(DRAFT_STORE)).toBeInstanceOf(InMemoryDraftStore)
    expect(resolve(WRITE_CORPUS)).toBeInstanceOf(KbStoreWriteCorpus)
  })

  it('binds the git workspace and the GitLab writer when it is', () => {
    const resolve = container(WIKI_ENV)
    expect(resolve(WRITE_WORKSPACE)).toBeInstanceOf(GitWorkspacePort)
    expect(resolve(WIKI_WRITER)).toBeInstanceOf(GitlabWikiWriter)
  })

  // E6: the wiki host and both tokens are catalogued. A save on the page binds the real writer and
  // workspace at the next call, and an explicit unset ('' row) binds the refusing ones again.
  it('binds the real writer and workspace after a page save and refuses again after an unset', () => {
    const { KB_WIKI_BASE_URL: _url, KB_WIKI_WRITE_TOKEN: _token, ...roots } = WIKI_ENV
    const resolve = container(roots)
    const writer = resolve(WIKI_WRITER) as WikiWriterPort
    const workspace = resolve(WRITE_WORKSPACE)
    expect(writer).toBeInstanceOf(UnavailableWikiWriter)
    expect(workspace).toBeInstanceOf(UnavailableWorkspacePort)
    expect(reloadableState(writer)).toMatchObject({
      label: 'KB wiki writer',
      variant: 'unavailable',
    })

    save(resolve, 'KB_WIKI_BASE_URL', 'https://wiki.example')
    save(resolve, 'KB_WIKI_WRITE_TOKEN', 'a-page-token')
    expect(writer).toBeInstanceOf(GitlabWikiWriter)
    expect(workspace).toBeInstanceOf(GitWorkspacePort)
    expect(reloadableState(writer)).toMatchObject({ variant: 'real' })

    save(resolve, 'KB_WIKI_WRITE_TOKEN', '')
    expect(writer).toBeInstanceOf(UnavailableWikiWriter)
    expect(workspace).toBeInstanceOf(GitWorkspacePort)
  })

  // A rebuilt writer must still know which grants the previous one spent, or a settings save would
  // turn every grant consumed in the last TTL window into a replayable one.
  it('keeps one grant spend store across a writer rebuild', async () => {
    const consume = jest.spyOn(SingleUseGrants.prototype, 'consume').mockReturnValue(false)
    try {
      const resolve = container(WIKI_ENV)
      const writer = resolve(WIKI_WRITER) as WikiWriterPort
      const draft = { wiki: 'w', base: 'b', patch: 'p', chain: 'c', id: draftId('w', 'b', 'p') }
      const grant = signWriteGrant(
        { chain: 'c', draftId: draft.id, purpose: 'wiki-write', exp: Date.now() + 60_000 },
        'a-grant-secret',
      )
      await writer.write({ draft: draft as Draft, grant })
      save(resolve, 'KB_WIKI_WRITE_TOKEN', 'a-rotated-token')
      await writer.write({ draft: draft as Draft, grant })
      expect(consume).toHaveBeenCalledTimes(2)
      expect(consume.mock.contexts[1]).toBe(consume.mock.contexts[0])
    } finally {
      consume.mockRestore()
    }
  })

  // A writer without its own write token is not a writer, so the workspace can be bound while the
  // writer is not: reading a wiki and pushing it are two credentials (plan decision 1).
  it('binds the workspace but refuses the writer when only the read side is configured', () => {
    const resolve = container({
      KB_WIKI_BASE_URL: 'https://gitlab.example.com',
      KB_WRITE_WORKSPACE_ROOT: '/srv/kb/agent',
      KB_WRITE_GRANT_SECRET: 'a-grant-secret',
    })
    expect(resolve(WRITE_WORKSPACE)).toBeInstanceOf(GitWorkspacePort)
    expect(resolve(WIKI_WRITER)).toBeInstanceOf(UnavailableWikiWriter)
  })

  // `WP-41.21`: the event receiver invalidates the caches that exist, which live in the session
  // module. The binding is an alias for the session's cache, so the module has to import the
  // session module that provides it; a dropped import would fail at boot, not in a factory test.
  it('binds the cache port to the session caches', () => {
    const provider = providers().find(
      (p): p is FactoryProvider =>
        typeof p === 'object' && p !== null && (p as FactoryProvider).provide === KNOWLEDGE_CACHE,
    )
    expect(provider?.useExisting).toBe(SessionKnowledgeCache)
    expect(Reflect.getMetadata('imports', KbWriteModule)).toContain(SessionModule)
  })

  it('provides the freshness scan and its driver, and imports the notification module', () => {
    const tokens = providers().map((p) =>
      typeof p === 'object' && p !== null ? (p as FactoryProvider).provide : p,
    )
    expect(tokens).toContain(FreshnessScanService)
    expect(Reflect.getMetadata('providers', KbApiModule)).toContain(FreshnessScanDriver)
    expect(Reflect.getMetadata('imports', KbWriteModule)).toContain(NotificationModule)
  })

  // `WP-40.6`: `DOC_REVIEW` is now an alias for the real agent rather than a factory of its own, so
  // the two tokens resolve to the identical instance -- the property `useExisting` is for.
  it('binds the doc-review port to the doc-review agent', () => {
    const resolve = container(WIKI_ENV)
    expect(resolve(DOC_REVIEW)).toBe(resolve(DocReviewAgent))
  })
})

describe('readKbWriteConfig, the feedback cap', () => {
  it('takes the configured cap', () => {
    expect(readKbWriteConfig(envOf({ KB_WRITE_FEEDBACK_CAP: '3' })).feedbackCap).toBe(3)
  })

  // Zero is a configured value and not a missing one: the store reads it as "no feedback at all"
  // (`draft-store.ts`'s `InMemoryDraftStore.cap`), so silently replacing it with the default would
  // hand a deployment that switched feedback off a budget of ten.
  it('keeps a configured zero', () => {
    expect(readKbWriteConfig(envOf({ KB_WRITE_FEEDBACK_CAP: '0' })).feedbackCap).toBe(0)
  })

  it.each([
    ['absent', undefined],
    ['blank', '  '],
    ['not a number', 'ten'],
    ['negative', '-1'],
    ['fractional', '2.5'],
  ])('falls back to the default cap when it is %s', (_name, raw) => {
    expect(readKbWriteConfig(envOf({ KB_WRITE_FEEDBACK_CAP: raw })).feedbackCap).toBe(
      DEFAULT_FEEDBACK_CAP,
    )
  })

  it('gives the draft store the cap it read', () => {
    const resolve = container({ ...WIKI_ENV, KB_WRITE_FEEDBACK_CAP: '4' })
    expect((resolve(DRAFT_STORE) as InMemoryDraftStore).cap).toBe(4)
  })

  // The durable store and the in-memory one behind one token, chosen by whether this deployment has
  // a database at all. It is the posture `AuditStore` takes with the same optional pool: a
  // deployment that has Postgres expects its rows to be there after a restart, and one that has
  // none still constructs and still serves a request from start to finish.
  it('binds the Postgres draft store when a pool is bound, with the cap it read', () => {
    const resolve = container(
      { ...WIKI_ENV, KB_WRITE_FEEDBACK_CAP: '4' },
      {} as KbStore,
      new Map([[PG_POOL, {} as Pool]]),
    )
    const store = resolve(DRAFT_STORE)
    expect(store).toBeInstanceOf(PostgresDraftStore)
    expect((store as PostgresDraftStore).cap).toBe(4)
  })

  it('binds the in-memory draft store when there is no pool, so a deployment without one still runs', () => {
    expect(container(WIKI_ENV)(DRAFT_STORE)).toBeInstanceOf(InMemoryDraftStore)
  })
})

describe('KbApiModule, the bounded-write allow-list', () => {
  // The in-memory store, because bootstrap provisions tables only for the durable one and this
  // describe is about the allow-list: a store that talked to a database here would make every one
  // of these assertions depend on there being one.
  async function registered(): Promise<GovernanceService> {
    const governance = new GovernanceService(new AuditStore())
    await new KbApiModule(governance).onApplicationBootstrap()
    return governance
  }

  // A write action that is not registered is refused by the envelope
  // (the `opts.write` branch of `GovernanceService.govern`), so a missing one is a route that 403s
  // forever. The names are
  // written out rather than read off `KB_WRITE_ACTIONS`, so that the module and the routes have to
  // agree instead of sharing one mistake.
  it.each([
    ['kb.refresh'],
    ['kb.write.chain'],
    ['kb.write.draft'],
    ['kb.write.feedback'],
    ['kb.write.authorize'],
    ['kb.write.confirm'],
    ['kb.write.dispose'],
    ['kb.write.station6.confirm'],
    ['kb.write.station6.dispose'],
    ['kb.write.station6.redraft'],
  ])('allows %s', async (action) => {
    expect((await registered()).isWriteAllowed(action)).toBe(true)
  })

  it('allows every action the write routes actually audit under', async () => {
    const governance = await registered()
    for (const action of Object.values(KB_WRITE_ACTIONS)) {
      expect(governance.isWriteAllowed(action)).toBe(true)
    }
  })

  // The allow-list is exact rather than a prefix: `assertWriteAllowed` matches the whole string, so
  // a route that spelled its action differently must NOT be allowed by accident.
  it.each([['kb.write'], ['kb.write.chains'], ['kb.memory']])(
    'does not allow %s',
    async (action) => {
      expect((await registered()).isWriteAllowed(action)).toBe(false)
    },
  )
})

describe('what KbWriteModule exports', () => {
  it('exports the gate and the corpus, which is what the documentation agent is wired to', () => {
    const exported = Reflect.getMetadata('exports', KbWriteModule) as unknown[]
    expect(exported).toEqual([
      WriteGateService,
      WRITE_CORPUS,
      // What `KbApiModule`'s event receiver and freshness driver are built over.
      WikiEventService,
      FreshnessScanService,
    ])
  })

  it('exports none of the gate its own collaborators', () => {
    const exported = Reflect.getMetadata('exports', KbWriteModule) as unknown[]
    // Exporting one of these would let a second module bind a second gate over the same store, and
    // two gates over one store is two answers to the feedback cap of `UC-KNOW-30`.
    for (const token of [
      DRAFT_STORE,
      WRITE_WORKSPACE,
      WIKI_WRITER,
      WRITE_GATE_OPTIONS,
      KB_WRITE_CONFIG,
    ]) {
      expect(exported).not.toContain(token)
    }
  })
})

describe('readKbWriteConfig, the repository estate the code-path check judges against', () => {
  // THE HOLE THIS CLOSES. The code-path check can only report a recorded repository this
  // deployment has never been pointed at when the caller hands it the roots, and nothing handed
  // them over, so the check was inert wherever it mattered. MEASURED on 2026-09-16: three pages
  // recording `example-workbench:scripts/rollout.js` passed a deployment whose one root is
  // `ai-workbench`.
  //
  // What that check DOES with the roots changed on 2026-09-17 and this block did not: it reports
  // rather than refuses, and the gate reads it at `authorize` to put the remark in an audit row
  // instead of running it in the blocking list. The wiring is the same fact either way, which is why
  // the cases below assert the estate reaching the options and never what is done with it.

  it('carries the configured roots onto the gate options', () => {
    // An existing directory, because the shared parse drops a root that is gone: this test asserts
    // the wiring and a made-up path would answer an empty list whatever the wiring did.
    const root = process.cwd()
    const resolve = container({ ...WIKI_ENV, CODE_SEARCH_ROOTS: root })

    expect((resolve(KB_WRITE_CONFIG) as KbWriteConfig).codeRoots).toEqual([root])
    expect((resolve(WRITE_GATE_OPTIONS) as WriteGateOptions).codeRoots).toEqual([root])
  })

  it('answers an empty estate when CODE_SEARCH_ROOTS is not configured', () => {
    // A deployment with no root configured knows no repository, which is not the same as knowing
    // that every recorded one is wrong, so the check has to stay quiet rather than refuse every
    // page that carries a record.
    expect(readKbWriteConfig(envOf({})).codeRoots).toEqual([])
    expect((container(WIKI_ENV)(WRITE_GATE_OPTIONS) as WriteGateOptions).codeRoots).toEqual([])
    expect((container(WIKI_ENV)(WIKI_EVENT_OPTIONS) as WikiEventOptions).codeRoots).toEqual([])
  })

  // The gate and the backstop over ONE estate, asserted by identity the way the layer table is.
  //
  // **THE REASON IS NOT THE ONE THIS CASE WAS WRITTEN WITH**, and the old one is worth naming
  // because it is now false: it said a backstop handed no roots would report a landed page as clean
  // while the gate refused the identical record. The gate refuses nothing over a repository since
  // the ruling of 2026-09-17, so there is no refusal left to disagree with.
  //
  // What one estate buys instead is that the two places a person meets this remark say the same
  // thing. It reaches them at the authorize audit row (`write-gate.service.ts`) and on a landed page
  // (`wiki-event.service.ts`), and with two estates an operator would be told a repository is
  // foreign in one of them and not in the other, over one page and one record.
  it('hands the gate and the event receiver the same configured roots', () => {
    const root = process.cwd()
    const resolve = container({ ...WIKI_ENV, CODE_SEARCH_ROOTS: root })
    const gate = resolve(WRITE_GATE_OPTIONS) as WriteGateOptions
    const events = resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions

    expect(events.codeRoots).toEqual([root])
    expect(events.codeRoots).toBe(gate.codeRoots)
  })

  // The excuse list travels with the estate and for the same reason: an operator who has accepted a
  // name as genuinely foreign has accepted it for both reports, and a list that reached one of them
  // would leave them silencing a page and still hearing about it.
  it('hands the gate and the event receiver the same excused repositories', () => {
    const resolve = container({
      ...WIKI_ENV,
      KB_WRITE_EXCUSED_REPOSITORIES: ' global-config , psa-core ',
    })
    const gate = resolve(WRITE_GATE_OPTIONS) as WriteGateOptions
    const events = resolve(WIKI_EVENT_OPTIONS) as WikiEventOptions

    // Trimmed and blank-free, because an operator writing a comma-separated list writes spaces.
    expect(gate.excusedRepositories).toEqual(['global-config', 'psa-core'])
    expect(events.excusedRepositories).toBe(gate.excusedRepositories)
  })

  it('excuses nothing when KB_WRITE_EXCUSED_REPOSITORIES is not configured', () => {
    // The deployment that has to keep working: an unset list excuses nothing rather than
    // everything, so every remark a deployment gets today it still gets.
    expect(readKbWriteConfig(envOf({})).excusedRepositories).toEqual([])
    const blank = readKbWriteConfig(envOf({ KB_WRITE_EXCUSED_REPOSITORIES: ' , ' }))
    expect(blank.excusedRepositories).toEqual([])
  })

  // The SAME parse the code analysis reads (`code-search-config.ts`), rather than a split of its
  // own: that one drops a directory that is gone, and a gate that kept it would refuse a
  // repository the analysis is happy to read.
  it('drops a configured root that is not a directory, the way the code analysis does', () => {
    const config = readKbWriteConfig(envOf({ CODE_SEARCH_ROOTS: '/srv/repos/gone-yesterday' }))
    expect(config.codeRoots).toEqual([])
  })

  it('fails the boot on a root the configuration cannot mean, rather than reading it narrowly', () => {
    // A relative root resolves against the backend's cwd, which is not a property anyone
    // configuring this can see, so the shared parse throws and startup fails. Asserted here
    // because this file is now a third reader of that variable.
    expect(() => readKbWriteConfig(envOf({ CODE_SEARCH_ROOTS: 'backend' }))).toThrow(
      'CODE_SEARCH_ROOTS',
    )
  })
})
