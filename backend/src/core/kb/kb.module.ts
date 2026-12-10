import { newTickId, withLogContext } from '../logging/log-context'
import { runsWorkerDrivers } from '../app-role'
import { Logger, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { AuditStore } from '../audit/audit.store'
import { IntegrationSettings } from '../settings/integration-settings'
import { isSettingKey, type SettingKey } from '../settings/integration-settings.catalogue'
import { reloadable, reloadableState, type Built, type Variant } from '../settings/reloadable'
import { AgenticAnswerGenerator, CODE_SEARCH_SYSTEM } from './answer/agentic-answer-generator'
import { AnthropicAnswerGenerator } from './answer/anthropic-answer-generator'
import { parseCodeSearchRoots } from './answer/code-search-config'
import {
  findClaudeBin,
  selectAgenticStreamer,
  selectCodeAgenticStreamer,
  selectStreamer,
} from './answer/provider-selection'
import { AiProviderModule, MODEL_GATEWAY, type ModelGateway } from '../ai-provider'
import { RetrieveThenGenerate } from './answer/retrieve-then-generate'
import { TemplateAnswerGenerator } from './answer/template-answer-generator'
import {
  COSINE_SCALE,
  rerankedScale,
  resolveConfidenceThreshold,
  RRF_SCALE,
  TieredAnswerGenerator,
  UNKNOWN_SCALE,
  type KbScoreScaled,
  type ScoreScale,
} from './answer/tiered-answer-generator'
import type { KbAnswerGenerator } from './answer/answer.types'
import { PluginKbCliAnswerService } from './answer/plugin-kb-cli-answer.service'
import { CachingEmbedder } from './caching-embedder'
import { Embedder, MockEmbedder } from './embedding'
import { parseRefreshMinutes } from './gitlab-source-reader'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor, refusalResidueClause, type IngestionReport } from './kb-ingestor'
import type { KbSource } from './kb-shape'
import { createKbPgPool, readKbPgConfig } from './kb-pg-pool'
import {
  buildKbReaders,
  buildKbSources,
  describeKbReaders,
  type KbSourceReaders,
} from './kb-source-readers'
import { KbReadService } from './kb-read.service'
import { DEFAULT_RERANK_POOL, KbSearchService } from './kb-search.service'
import type { KbStore } from './kb-store'
import { KbVisibilityService } from './kb-visibility.service'
import { PgVectorKbStore } from './pgvector-kb-store'
import { RefreshQueue } from './refresh-queue'
import type { Reranker } from './reranker'
import { MockSourceReader, type SourceReader } from './source-reader'
import { TeiEmbedder } from './tei-embedder'
import { TeiReranker } from './tei-reranker'
import { PostgresTranslationStore } from './translation-store'
import { createModelTranslator, TranslationService } from './translation.service'
import { parsePluginKbConfigs, type PluginKb } from './plugin-kb-config'

// The mock|real embedder seam (design 2026-07-14 §2.1) — same pattern as buildKbReaders (source
// readers) and selectStreamer (answer generation): a config value present selects the real
// implementation, absent falls back to the deterministic offline mock.
function buildEmbedder(cfg: ConfigService, opts?: { cached?: boolean }): Embedder {
  const url = cfg.get<string>('KB_EMBEDDER_URL')
  if (!url) {
    return new MockEmbedder()
  }
  // Optional per-request timeout override for slow/shared TEI hosts (default lives in TeiEmbedder).
  const timeoutRaw = Number(cfg.get<string>('KB_EMBEDDER_TIMEOUT_MS'))
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined
  const real: Embedder = new TeiEmbedder(url, timeoutMs)
  // Optional persistent vector cache so a restart reuses embeddings instead of re-embedding every
  // chunk through the model (minutes on a slow host). Absent → the real embedder is used directly.
  // Only ingestion asks for it: the cache holds passage vectors only, search embeds queries, and the
  // store reads nothing but `dimension`. Each CachingEmbedder loads the whole file into its own map,
  // so every other caller taking one would only multiply boot time and heap.
  const cacheFile = opts?.cached ? cfg.get<string>('KB_EMBEDDER_CACHE_FILE') : undefined
  return cacheFile ? new CachingEmbedder(real, cacheFile) : real
}

// Spellings that turn the rerank kill switch off. Unlike this repo's opt-in flags (`OIDC_ENABLED ===
// 'true'`), this one is an opt-OUT reached for during an incident — a TEI reranker outage — so it is
// lenient: trimmed, lower-cased, and every ordinary way of writing "off" counts. A strict `=== 'false'`
// would leave rerank running for `0`/`off`/`no`/`False`, i.e. fail exactly when it is needed. Leniency
// is one-directional and safe here: none of these values could plausibly have meant "on".
const RERANK_OFF = new Set(['false', '0', 'off', 'no'])

// The spellings that mean "on". Rerank is on by default, so this set changes no outcome — it exists
// purely so `buildReranker` can tell a deliberate "on" from a value it did not understand. Without
// that distinction there is nothing to warn about, and `disabled` / `none` / `n` / `f` are indeed the
// spellings people reach for.
const RERANK_ON = new Set(['true', '1', 'on', 'yes'])

// The rerank seam — buildEmbedder's shape plus that global kill switch. Rerank needs its own TEI
// endpoint and adds a round trip per search, so operations must be able to turn it off without a
// redeploy (mirroring AWS Bedrock's BEDROCK_KB_RERANKING_ENABLED, design §7.4). `undefined` means there
// is no reranker on the production path at all and retrieval behaves exactly as it did before this
// seam. Exported for direct unit testing — constructing a TeiReranker never opens a connection.
export function buildReranker(cfg: ConfigService): Reranker | undefined {
  const flag = (cfg.get<string>('KB_RERANK_ENABLED') ?? '').trim().toLowerCase()
  if (RERANK_OFF.has(flag)) {
    return undefined
  }
  const url = cfg.get<string>('KB_RERANKER_URL')
  if (!url) {
    return undefined
  }
  // A kill switch cannot fail safe here — the default is ON — so the least it can do is contradict
  // the operator out loud. `disabled`, `none`, `n`, `f` all fall past RERANK_OFF and construct a live
  // TeiReranker; during the TEI outage this switch exists for, that leaves rerank hammering a dead
  // endpoint while whoever typed it believes it is off, with nothing in the logs to say otherwise.
  // Placed after the URL check so the claim "rerank stays ON" is true when it is made.
  if (flag !== '' && !RERANK_ON.has(flag)) {
    new Logger('KbRerank').warn(
      `KB_RERANK_ENABLED="${flag}" is not a value this switch understands — rerank stays ON against ` +
        `${url}. To turn it off use one of: ${[...RERANK_OFF].join(', ')}.`,
    )
  }
  // Optional per-request timeout override for slow/shared TEI hosts (default lives in TeiReranker).
  const raw = Number(cfg.get<string>('KB_RERANKER_TIMEOUT_MS'))
  return new TeiReranker(url, Number.isFinite(raw) && raw > 0 ? raw : undefined)
}

// Candidate depth sent to the reranker; a non-numeric or non-positive value falls back to the default.
export function parseRerankPool(cfg: ConfigService): number {
  const raw = Number(cfg.get<string>('KB_RERANK_POOL'))
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RERANK_POOL
}

// The wipe guard's override (KbIngestor.refusesFullWipe, human ruling 2026-08-04): a comma-separated
// list of source ids whose full pull may tombstone 100% of that source's live documents. Empty/unset
// (the normal state) means the guard is on for every source. Deliberately an env var: emptying a
// source on purpose is an operator decision that must be recorded outside the code, and the ingestor
// warns at construction whenever this is non-empty so a leftover value cannot sit here unnoticed.
//
// **What the guard does NOT cover, stated here because this is where a reader learns what it does.**
// The refusal triggers only on a full pull that continues NO live document of that source. A pull that
// lists SOME of them — the mis-set branch/space/project that still overlaps the real one, which is the
// common shape of the mistake, not the rare one — is accepted, and every live document the listing
// omitted is tombstoned silently and reports success. Setting this variable is therefore not the only
// way to lose documents; it is only the way to lose all of them at once. Partial loss is caught
// downstream (search reports `index-empty` only when the corpus is empty, so it is not caught there
// either) or not at all, and detecting it needs a listing-size sanity check the guard does not have.
export function parseAllowFullWipeSources(raw: string | undefined): KbSource[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

// The production `KbIngestor`. Extracted from the `@Module` provider (which is now `useFactory:
// buildKbIngestor`, leaving no glue at the call site) because the join between
// `parseAllowFullWipeSources` and the constructor's `allowFullWipeSources` parameter was the only
// untested part of the override: the helper had tests, the parameter had tests, and deleting the
// argument here left every one of them green while making the guard permanently un-disarmable — the
// escape hatch named in `.env.example` and in the refusal message would simply not exist, and an
// operator who legitimately empties a source would have no way through.
export function buildKbIngestor(
  store: KbStore,
  sources: KbSourceReaders,
  translations: PostgresTranslationStore,
  cfg: ConfigService,
): KbIngestor {
  return new KbIngestor(
    store,
    () => sources.readers(),
    buildEmbedder(cfg, { cached: true }),
    undefined,
    (id) => void translations.deleteForDoc(id).catch(() => undefined),
    parseAllowFullWipeSources(cfg.get<string>('KB_ALLOW_FULL_WIPE_SOURCES')),
  )
}

// Injection token for the ingestion seam (DESIGN-0014-C §mock|real). The set of readers is built from
// the integration settings: at boot, nothing configured binds the offline mock corpus; after boot it
// never does (see `kbSourceReaders` below, which binds a `KbSourceReaders` that follows them).
export const KB_SOURCE_READERS = Symbol('KB_SOURCE_READERS')

// Every integration setting the reader builders read (`buildKbReaders`). The deprecated
// KB_GITLAB_BASE_URL stays an env-only fallback and is not one of them.
const KB_READER_KEYS: readonly SettingKey[] = [
  'GITLAB_BASE_URL',
  'KB_GITLAB_TOKEN',
  'KB_GITLAB_PROJECTS',
  'KB_GITLAB_PROJECT',
  'KB_GITLAB_BRANCH',
  'KB_GITLAB_PROJECT_SETTINGS',
  'KB_GITLAB_LANG',
  'KB_GITLAB_INGEST_PATHS',
  'KB_GITLAB_EXCLUDE_PATHS',
  'KB_GITLAB_WIKIS',
  'ERPNEXT_BASE_URL',
  'ERPNEXT_API_KEY',
  'ERPNEXT_API_SECRET',
  'KB_ERPNEXT_BASE_URL',
  'KB_ERPNEXT_API_KEY',
  'KB_ERPNEXT_API_SECRET',
  'KB_ERPNEXT_LANG',
]

// The reader list, rebuilt on the first ingest run after one of KB_READER_KEYS changed. Each new
// reader takes over the ingest state of the previous reader that lists the same documents, so only
// a source whose settings changed is listed again in full. A run already going finishes on the list
// it started with.
//
// At boot the list is built from the environment alone (IntegrationSettingsModule applies the stored
// rows later), with the behaviour it always had: a value that does not parse stops the boot with its
// own message, and nothing configured binds the offline demo corpus.
//
// After boot every source stands on its own. A stored value can fail here although each one was
// validated when it was saved: KB_GITLAB_PROJECT_SETTINGS and the per-project path entries are
// checked against KB_GITLAB_PROJECTS only by the reader parsers, so taking a project off that list
// while another key still names it is enough. That source binds no reader, and its error names the
// key, never the value (the parser's message may quote it); every other source keeps refreshing.
// The failed source's last readers stay the ones to hand over from, so repairing its setting does not
// pull it again in full.
// The demo corpus is never bound after boot: its full pull covers gitlab, confluence and
// erpnext, against the real index. With no reader left the binding is unavailable and ingests nothing.
function kbSourceReaders(settings: IntegrationSettings): KbSourceReaders {
  const log = new Logger('KbSources')
  let previous: SourceReader[] = []
  let booting = true
  let bootFailure: unknown
  const bound = (
    readers: SourceReader[],
    variant: Variant,
    reason?: string,
    handOver: SourceReader[] = readers,
  ): Built<KbSourceReaders> => {
    previous = handOver
    return {
      instance: { readers: () => readers },
      variant,
      ...(reason === undefined ? {} : { reason }),
    }
  }
  const atBoot = (get: (key: string) => string | undefined): Built<KbSourceReaders> => {
    let readers: SourceReader[]
    try {
      readers = buildKbReaders(get)
    } catch (e) {
      bootFailure = e
      throw new Error(`${settingNamedIn(e) ?? 'a KB source setting'} does not parse`)
    }
    log.log(`KB ingestion sources: ${describeKbReaders(readers)}`)
    return readers.some((r) => r instanceof MockSourceReader)
      ? bound(readers, 'mock', 'no KB source is configured')
      : bound(readers, 'real')
  }
  const sources = reloadable<KbSourceReaders>({
    settings,
    keys: KB_READER_KEYS,
    label: 'KB source readers',
    build: (env) => {
      const get = (key: string) => env[key]
      if (booting) {
        return atBoot(get)
      }
      const { readers, failures } = buildKbSources(get, previous)
      const failed = failures.map((f) => settingNamedIn(f.error) ?? f.source)
      for (const name of failed) {
        log.error(`${name} does not parse, so that KB source is not ingested`)
      }
      const reason = failed.length > 0 ? `${failed.join(', ')} does not parse` : undefined
      // A source is a reader class; one that failed has no new reader of its class, so its earlier
      // readers are carried as hand-over state until it builds again.
      const carried =
        failures.length === 0
          ? []
          : previous.filter((old) => !readers.some((r) => r.constructor === old.constructor))
      const handOver = [...readers, ...carried]
      if (readers.length === 0) {
        return bound([], 'unavailable', reason ?? 'no KB source is configured', handOver)
      }
      log.log(`KB ingestion sources: ${describeKbReaders(readers)}`)
      return bound(readers, 'real', reason, handOver)
    },
    fallback: (reason) => bound([], 'unavailable', reason),
  })
  reloadableState(sources)
  booting = false
  if (bootFailure !== undefined) {
    throw bootFailure
  }
  return sources
}

// The key a KB parser rejected: their messages start with it. Only a catalogued key name is passed
// on, never anything else from the message.
function settingNamedIn(e: unknown): SettingKey | undefined {
  const key = /^[A-Z][A-Z0-9_]+/.exec(e instanceof Error ? e.message : '')?.[0] ?? ''
  return isSettingKey(key) ? key : undefined
}

// Injection token for the answer-generation seam (spec §3 + addendum). CLI-first: a local logged-in
// `claude` (no API key) → the Anthropic API key → the no-model TemplateAnswerGenerator. The model
// generators (CLI or API) share AnthropicAnswerGenerator, swapping only the injected TextStreamFn.
export const ANSWER_GENERATOR = Symbol('ANSWER_GENERATOR')

// Injection token for the plugin-KB registry (route B ingest). Parsed from env config.
export const PLUGIN_KB_REGISTRY = Symbol('PLUGIN_KB_REGISTRY')

// Injection token for the plugin-KB CLI answer service (route B answer).
export const PLUGIN_KB_CLI_ANSWER = Symbol('PLUGIN_KB_CLI_ANSWER')

// Injection token for the KbStore port (design 2026-07-16 §KbStore port). Every KB read/write
// consumer — including `KbController` and `KpiCollectorService` — talks to this port, never a
// concrete store directly, so ingestion and reads always hit the SAME backing store (a stray direct
// `KbIndex`/`PgVectorKbStore` reference would split-brain: writes land in pgvector while that one
// reader keeps polling an empty in-memory index). `chooseKbStore` below picks the concrete
// implementation from config.
export const KB_STORE = Symbol('KB_STORE')

// Config-selected store (design 2026-07-16 §KbStore port, Task 6): `KB_PG_*` present => the real
// pgvector store (and assert the embedder's output dimension matches the configured column dimension
// so a mock/e5 mixup, or a swapped model, fails fast at boot instead of silently rejecting every
// vector on first insert); absent => the in-memory default. Exported for direct unit testing —
// constructing a `Pool` never connects, so this is safe to call without a real database.
export function chooseKbStore(
  get: (key: string) => string | undefined,
  embedderDim: number,
): KbStore {
  const cfg = readKbPgConfig(get)
  if (!cfg) {
    return new InMemoryKbStore()
  }
  const schema = get('KB_PG_SCHEMA') ?? 'public'
  const store = new PgVectorKbStore(createKbPgPool(cfg), cfg.dim, schema)
  store.assertEmbedderDimension(embedderDim)
  return store
}

// Which scale the scores on THIS deployment's retrieval path are on (see `ScoreScale`,
// tiered-answer-generator.ts). The confidence gate compares a configured number against those scores,
// and this repo runs two stores at once (a container stack on pgvector, the local backend on the
// in-memory one), so the number cannot be right for both. Asked here, at the one place that knows
// which store was just built.
//
// ASKS THE STORE FIRST, and that is the shape this should keep: the scale is a property of the store,
// not of a table kept over here, and the moment `kb-store.ts` declares `scoreScale()` and the two
// implementations answer it, the `instanceof` pair below stops being consulted and can go. It exists
// because those three files sit outside this change; classifying by the CONSTRUCTED CLASS rather than
// by the config that chose it at least cannot drift away from `chooseKbStore`.
//
// `reranked` is not a detail. A reranker rewrites every hit's score with its own cross-encoder output
// (reranker.ts), so on a reranked deployment the numbers the gate reads never came from the store, and
// judging an operator's threshold against the store's range would be a confident false statement.
export function kbScoreScale(store: KbStore, reranked: boolean): ScoreScale {
  const base = storeScoreScale(store)
  return reranked ? rerankedScale(base) : base
}

function storeScoreScale(store: KbStore): ScoreScale {
  const asked = (store as Partial<KbScoreScaled>).scoreScale?.()
  if (asked) {
    return asked
  }
  if (store instanceof PgVectorKbStore) {
    return COSINE_SCALE
  }
  if (store instanceof InMemoryKbStore) {
    return RRF_SCALE
  }
  return UNKNOWN_SCALE
}

// Wires the knowledge axis: one shared `KB_STORE` (config-selected: real pgvector, or the in-memory
// default — see `chooseKbStore`), a writer (`KbIngestor`) and a reader (`KbSearchService`). At boot it
// seeds the store from the SourceReader so the gateway's `kb.search` serves real hybrid results
// immediately. The two `Embedder` instances are the split ingest/query "pools" of DESIGN-0014-C (the
// same local model, separate so bulk ingest can't starve live search). Exports the search service so
// `GatewayModule` can bind the real `kb.search` tool.
@Module({
  imports: [AiProviderModule],
  providers: [
    {
      provide: KB_STORE,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): KbStore => {
        const embedder = buildEmbedder(cfg)
        return chooseKbStore((k) => cfg.get<string>(k), embedder.dimension)
      },
    },
    { provide: KbVisibilityService, useFactory: () => new KbVisibilityService() },
    {
      provide: KB_SOURCE_READERS,
      inject: [IntegrationSettings],
      useFactory: kbSourceReaders,
    },
    PostgresTranslationStore,
    {
      provide: KbIngestor,
      useFactory: buildKbIngestor,
      inject: [KB_STORE, KB_SOURCE_READERS, PostgresTranslationStore, ConfigService],
    },
    {
      provide: TranslationService,
      inject: [KB_STORE, PostgresTranslationStore, MODEL_GATEWAY],
      useFactory: (
        store: KbStore,
        translations: PostgresTranslationStore,
        gateway: ModelGateway,
      ) => {
        // The route of `kb-translation` decides the model at every call; a purpose without one is a
        // typed refusal when a translation is requested, not a missing translator.
        return new TranslationService(
          store,
          translations,
          createModelTranslator(selectStreamer(gateway, 'kb-translation')),
          'claude-opus-4-8',
        )
      },
    },
    {
      provide: KbSearchService,
      useFactory: (store: KbStore, visibility: KbVisibilityService, cfg: ConfigService) =>
        new KbSearchService(
          store,
          visibility,
          buildEmbedder(cfg),
          buildReranker(cfg),
          parseRerankPool(cfg),
        ),
      inject: [KB_STORE, KbVisibilityService, ConfigService],
    },
    {
      provide: KbReadService,
      useFactory: (
        store: KbStore,
        search: KbSearchService,
        visibility: KbVisibilityService,
        audit: AuditStore,
      ) => new KbReadService(store, search, visibility, audit),
      inject: [KB_STORE, KbSearchService, KbVisibilityService, AuditStore],
    },
    {
      provide: ANSWER_GENERATOR,
      useFactory: (
        gateway: ModelGateway,
        read: KbReadService,
        cfg: ConfigService,
        store: KbStore,
      ): KbAnswerGenerator => {
        // Every channel exists at assembly and asks its purpose's route at every call (design
        // P§3.11): the answer, the agentic loop and the code channel each have their own purpose, so
        // a route changed on the Routes tab reaches the next question. What is not served by
        // configuration is decided per question in `TieredAnswerGenerator`, never here.
        const template = new TemplateAnswerGenerator()
        const tier2 = new AnthropicAnswerGenerator(selectStreamer(gateway, 'kb-answer'), template)
        const fast = new RetrieveThenGenerate(read, tier2)
        const agentic = new AgenticAnswerGenerator(
          read,
          selectAgenticStreamer(gateway, 'kb-agentic'),
          fast,
        )

        // The code-search channel (spec §3.1). The roots come from config, and parsing already runs
        // at assembly time — a mistyped root (a relative path, `..`) has to be called out **at
        // startup**, because its consequence is "the range the model can reach is not the range the
        // operators think it is", and that deviation is completely invisible at runtime. A directory
        // that does not exist is silently dropped by the parse, and the channel degrades to null.
        const codeRoots = parseCodeSearchRoots(cfg.get<string>('CODE_SEARCH_ROOTS'))
        // The fourth argument is the code channel's own system prompt (Task 6B). **It must not be
        // omitted** — omit it and the model gets Grep but no guidance whatsoever on when to use it,
        // and "the model cannot tell the two tool mechanisms apart" is exactly the risk spec §5.3
        // lists as the most uncertain one.
        const agenticWithCode =
          codeRoots.length > 0
            ? new AgenticAnswerGenerator(
                read,
                selectCodeAgenticStreamer(gateway, 'kb-code-search', codeRoots),
                fast,
                CODE_SEARCH_SYSTEM,
              )
            : null

        // THE CONFIDENCE GATE, and the startup guard over it. The threshold is a number on the score
        // scale of the store that was just constructed (in-memory RRF vs pgvector+e5 raw cosine), and
        // one configured number cannot be right for both: 0.015, the value this repo shipped and
        // `.env.example` still documents, sits BELOW the lowest score the in-memory store can return
        // and far below every score the e5 embedder produces, so on both of the developer's
        // deployments that gate had never once fired on anything but zero hits.
        //
        // So the scale supplies the default, a configured value may override it, and a configured
        // value that cannot work on this scale is REFUSED out loud rather than installed. The line is
        // printed either way, on every boot: a gate that is silently dead for the life of a deployment
        // is the whole defect here, and the next store switch would bring it straight back.
        // `buildReranker` is asked rather than `KB_RERANKER_URL` read again, so "is a reranker on this
        // path" is decided once, by the function that decides it for the search service too. It costs
        // a second TeiReranker object (constructing one opens no connection) and, for a KB_RERANK_-
        // ENABLED spelling it does not understand, a second copy of that warning.
        const scale = kbScoreScale(store, buildReranker(cfg) !== undefined)
        const gate = resolveConfidenceThreshold(scale, cfg.get<string>('KB_CONFIDENCE_THRESHOLD'))
        const logger = new Logger('KbConfidence')
        if (gate.rejected) {
          logger.warn(gate.message)
        } else {
          logger.log(gate.message)
        }
        return new TieredAnswerGenerator(fast, agentic, agenticWithCode, gate.threshold, gateway)
      },
      // KB_STORE last so the three arguments that were here before keep their positions.
      inject: [MODEL_GATEWAY, KbReadService, ConfigService, KB_STORE],
    },
    {
      provide: RefreshQueue,
      inject: [KbIngestor],
      useFactory: (ingestor: KbIngestor) => {
        const logger = new Logger('KbRefresh')
        // The queue's job: one ingest, logged. A throw is recorded by the queue as lastError and
        // warned here — a failed pull never takes the app down; the index keeps serving its last
        // good state and the `asOf` contract tells the reader how old that is.
        return new RefreshQueue(async (): Promise<IngestionReport> => {
          try {
            const r = await ingestor.ingestAll()
            // A refused pull rolls its own writes back and un-counts them, so a purely-refused refresh
            // leaves every counter at zero and the summary below does not print — which is why the
            // refusal has to be announced here, or the refresh would read as "nothing to do", the
            // exact silence the guard exists to break. (It did NOT always un-count them: a refusal
            // used to log this ERROR and then, one line later, an ordinary `2 created` success
            // summary. `report.created -= rolledBack` in KbIngestor is what makes the two agree.)
            for (const refusal of r.refusals) {
              // The residue sentence comes from KbIngestor's own `refusalResidueClause`, not from a
              // second copy of the same ternary here. The copy is how this line ended up claiming
              // "Nothing was changed" for a refusal that had persisted an out-of-scope update, and how
              // its zero-branch drifted unpinned (`> 0` → `>= 0` printed "0 document(s) … could not be
              // restored" on every ordinary refusal and no test noticed).
              logger.error(
                `KB refresh REFUSED a full pull for '${refusal.sources.join(',')}': it would have ` +
                  `tombstoned all ${refusal.liveDocuments} live document(s) of that source. ` +
                  refusalResidueClause(refusal) +
                  ` Check the source's configuration before the next refresh.`,
              )
            }
            if (r.created || r.updated || r.tombstoned) {
              logger.log(
                `KB ingest: ${r.created} created, ${r.updated} updated, ${r.tombstoned} tombstoned, ${r.skipped} skipped (index v${r.indexVersion})`,
              )
            }
            return r
          } catch (err) {
            logger.warn(`KB ingest failed — serving the last good index: ${String(err)}`)
            throw err
          }
        })
      },
    },
    {
      provide: PLUGIN_KB_REGISTRY,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): PluginKb[] =>
        parsePluginKbConfigs((key) => cfg.get<string>(key)),
    },
    {
      provide: PLUGIN_KB_CLI_ANSWER,
      // ANSWER_GENERATOR is no longer injected: route B refuses instead of falling back to the main
      // corpus (human ruling 2026-08-04), so it should not even hold a target it could fall back to.
      inject: [PLUGIN_KB_REGISTRY],
      useFactory: (registry: PluginKb[]) => new PluginKbCliAnswerService(registry, findClaudeBin),
    },
  ],
  exports: [
    KbSearchService,
    KbIngestor,
    KB_STORE,
    KbReadService,
    // Exported for `WP-39.7`, which reads wiki pages straight from `KB_STORE` because it needs the
    // document's `contentHash` and `ContractKbDocument` does not carry one. Every other read path
    // narrows by visibility, and a reader that took the store without this would be the one place
    // that silently does not — on the day governed sources are switched on.
    KbVisibilityService,
    ANSWER_GENERATOR,
    RefreshQueue,
    TranslationService,
    PostgresTranslationStore,
    PLUGIN_KB_REGISTRY,
    PLUGIN_KB_CLI_ANSWER,
  ],
})
export class KbModule implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly queue: RefreshQueue,
    private readonly config: ConfigService,
    private readonly translations: PostgresTranslationStore,
  ) {}

  // Boot no longer blocks on the corpus (spec §7.3): the initial ingest is just the first queued
  // refresh, running in the background while the app already serves. The interval keeps the index
  // fresh; idle rounds are 1-3 API calls thanks to the reader's fingerprint short-circuit.
  async onApplicationBootstrap(): Promise<void> {
    await this.translations.ensureTable()
    // Ingest is worker work (APP_ROLE, core/app-role.ts): `api` neither ingests nor refreshes.
    if (!runsWorkerDrivers()) return
    withLogContext({ reqId: newTickId('kb-ingest') }, () => this.queue.trigger())
    const minutes = parseRefreshMinutes(this.config.get<string>('KB_REFRESH_INTERVAL_MINUTES'))
    if (minutes > 0) {
      this.timer = setInterval(
        () => withLogContext({ reqId: newTickId('kb-ingest') }, () => this.queue.trigger()),
        minutes * 60_000,
      )
      this.timer.unref()
    }
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer)
    }
    this.queue.stop()
  }
}
