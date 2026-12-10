import { Inject, Module, OnApplicationBootstrap } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { AuditStore } from '../../audit/audit.store'
import { PG_POOL } from '../../db/database.module'
import { DocReviewAgent } from '../../docs/review/doc-review.agent'
import { DocReviewModule } from '../../docs/review/doc-review.module'
import { parseWholeNonNegativeEnv } from '../../util/env-number'
import { IntegrationSettings } from '../../settings/integration-settings'
import type { SettingKey } from '../../settings/integration-settings.catalogue'
import { reloadable } from '../../settings/reloadable'
import { SessionKnowledgeCache } from '../../../session/session-knowledge-cache'
import { SessionModule } from '../../../session/session.module'
import { NotificationModule } from '../../../notification/notification.module'
import { NOTIFICATION_PORT, type NotificationPort } from '../../../notification/notification.port'
import { parseCodeSearchRoots } from '../answer/code-search-config'
import { GitCliProbe } from '../freshness/git-probe'
import { FreshnessScanService } from '../freshness/freshness-scan.service'
import { KbModule, KB_STORE } from '../kb.module'
import { loadKbOwners } from '../kb-owners'
import type { KbStore } from '../kb-store'
import { DOC_REVIEW } from './doc-review.port'
import { DRAFT_STORE, InMemoryDraftStore, type DraftStorePort } from './draft-store'
import { GitWorkspacePort } from './git-workspace'
import { parseGitWorkspaceConfig } from './git-workspace-config'
import { GitlabWikiWriter, parseGitlabWikiWriterConfig } from './gitlab-wiki-writer'
import { KNOWLEDGE_CACHE } from './knowledge-cache.port'
import { DEFAULT_LAYER_RULES, GENERAL_WIKI, parseLayerRules, type LayerRule } from './layer'
import { PostgresDraftStore } from './pg-draft-store'
import { WIKI_EVENT_OPTIONS, WikiEventService, type WikiEventOptions } from './wiki-event.service'
import { UnavailableWikiWriter, WIKI_WRITER } from './wiki-writer.port'
import { UnavailableWorkspacePort, WRITE_WORKSPACE } from './workspace.port'
import {
  KbStoreWriteCorpus,
  WRITE_CORPUS,
  wikiDocumentId,
  type WriteCorpusPort,
} from './write-corpus'
import { WRITE_GATE_OPTIONS, WriteGateService, type WriteGateOptions } from './write-gate.service'
import { SingleUseGrants } from './write-grant'
import {
  DEFAULT_FEEDBACK_CAP,
  WRITE_GRANT_TTL_MS,
  type WikiWriterPort,
  type WriteWorkspacePort,
} from './write-shapes'

// The KB write path of `WP-39.6`, as one module: the gate, its store, its workspace and writer, the
// event backstop, station 6's held drafts and the freshness scan, all over the one configuration
// this module reads. Its routes are `KbApiModule`'s (`kb-api/kb-api.module.ts`), which imports this
// module; `WorkflowModule` and `DocAgentApiModule` import it for the gate station 6 and the
// documentation agent are wired to.
//
// **The write path is bound HERE and not in `core/kb/kb.module.ts`**, which is where the store it
// reads lives. The reason is concrete: that file DECLARES `KB_STORE`, and a provider registered
// beside the declaration is decorated while the module is still initializing, so a service in that
// file carrying `@Inject(KB_STORE)` resolves the token before it exists. `KB_STORE` and
// `RefreshQueue` are both exported by the core module, so this one can inject them without that
// hazard.
//
// Every write the routes expose registers on the bounded-write allow-list in `KbApiModule`'s
// `onApplicationBootstrap`, next to the routes that audit under those names.

// The one injection token this module declares. It exists so that the grant secret is read and
// trimmed EXACTLY ONCE and the layer table is parsed exactly once, and both are then handed to every
// consumer from one place. Two reads would be two answers:
//
//   * the gate SIGNS a grant with the secret and the writer VERIFIES it under the same secret, which
//     it trims itself (`gitlab-wiki-writer.ts:98-102`). A minter that did not trim would sign under
//     a different key and every grant would come back as `no-grant`.
//   * which layer a page is in decides whether its change is forced to a human confirmation
//     (`UC-KNOW-12`), so a second table would be a second answer to that question and the forced
//     confirmation would depend on which consumer was asked.
export const KB_WRITE_CONFIG = Symbol('KB_WRITE_CONFIG')

// The catalogued keys each wiki binding reads; the roots and the grant secret are bootstrap settings
// and come from the base environment (`settings.env()` carries them unchanged).
const WORKSPACE_KEYS: readonly SettingKey[] = [
  'KB_WIKI_BASE_URL',
  'KB_WIKI_READ_TOKEN',
  'KB_WIKI_BRANCH',
]
const WRITER_KEYS: readonly SettingKey[] = [
  'KB_WIKI_BASE_URL',
  'KB_WIKI_WRITE_TOKEN',
  'KB_WIKI_BRANCH',
]

// The general wiki at the moment of the call (`KB_WRITE_GENERAL_WIKI` is catalogued, so a page save
// moves it without a restart). The gate and the event backstop both read it here, so they cannot end
// up with two different general wikis, which would be a corpus the gate reads and the backstop does
// not (`write-corpus.ts:comparableWikis`).
//
// It is the second wiki every draft and every landed page is compared against, because the layer
// architecture puts the general rules in `general-wiki` and each project's own pages in that
// project's wiki, and a project page that restates a general rule is a defect
// (`docs/knowledge-layers.md`).
//
// **The default is a bare wiki NAME and a deployment addresses a wiki by its PATH WITH NAMESPACE**,
// which `git-workspace.ts` turns into `<baseUrl>/<wiki>.wiki.git`. So a deployment whose general
// wiki is not literally called `general-wiki` (ours is reached as `workbench-demo/general-wiki`) has to set
// this variable, and until it does the cross-wiki read comes back EMPTY, which is indistinguishable
// from a general wiki with nothing in it. Blank counts as absent (`settings.get` trims): an empty
// wiki name would be a third state that matches nothing and says so nowhere.
const generalWikiOf = (settings: IntegrationSettings): string =>
  settings.get('KB_WRITE_GENERAL_WIKI') ?? GENERAL_WIKI

// Everything the write path reads out of the environment, resolved once.
export interface KbWriteConfig {
  // Absent, never empty, when this deployment configures no secret. The two are read differently
  // downstream and only one of them is honest: with `undefined` the gate refuses
  // `writer-unavailable` before it spends a review call (the missing-grant-secret branch of
  // `WriteGateService.decide`) and the event receiver reports that bypass detection is not
  // configured (`wiki-event.service.ts`'s `notConfigured`). An empty string would sign and verify
  // under an empty key, which `verifyWriteGrant` rejects at the write instead of at the authorize
  // (`write-grant.ts:57-64`), so the failure would land one step too late.
  grantSecret?: string
  grantTtlMs: number
  layerRules: readonly LayerRule[]
  feedbackCap: number
  // The directories this deployment reads code out of (`CODE_SEARCH_ROOTS`), so the code-path check
  // can ask whether a repository a page records is one this deployment has ever been pointed at
  // (`checks/code-path-record.ts`). Always an array, empty when nothing is configured, because an
  // empty estate and an unread setting are the same fact to that check and it must not turn either
  // into a finding.
  //
  // The SAME parse the code analysis reads, rather than a second one (`code-search-config.ts`,
  // also read by `doc-agent-api.module.ts` and `core/kb/kb.module.ts`). Two readings would let the
  // gate refuse a repository the analysis happily reads, and it is the drop of a directory that is
  // gone which makes the two diverge. That parse also throws on a relative root and on a `..`
  // segment, which fails the boot loudly, and this is the third reader of a variable that was
  // already boot-fatal, so nothing about a misconfigured deployment changes here.
  codeRoots: readonly string[]
  // The repository names an operator has looked at and accepted as genuinely foreign, from
  // `KB_WRITE_EXCUSED_REPOSITORIES`. Always an array, empty when nothing is configured.
  //
  // It exists because the remark about such a repository is TRUE and REPEATS: the page records a
  // system this deployment holds no checkout of, so every event that touches it produces the same
  // remark for as long as the page exists, and the report ends up permanently non-empty, which is
  // the one failure a report has (plan decision 6, `event-checks.ts:20-23`). An operator who has
  // looked at a name once needs a way to say so.
  //
  // What it does NOT do is affect any refusal: the remark has not been able to block a write since
  // the ruling of 2026-09-17, so nothing here can widen what this deployment writes. The rule and
  // its limits are at `checks/run-checks.ts`'s `excusedRepositories`.
  excusedRepositories: readonly string[]
}

// Reads the write path's configuration. Exported for direct unit testing, the way `chooseKbStore`
// and `buildReranker` are (`core/kb/kb.module.ts:174-179`): the joins between an environment
// variable and the constructor parameter it ends up in are what a factory silently loses, and
// nothing else would notice.
export function readKbWriteConfig(get: (key: string) => string | undefined): KbWriteConfig {
  // ONE trim, for both the grant it mints and the receipt it verifies. Blank counts as absent for
  // the reason on `grantSecret` above.
  const grantSecret = get('KB_WRITE_GRANT_SECRET')?.trim()
  return {
    grantSecret: grantSecret || undefined,
    // Not configurable, deliberately. The window exists for the round trip between the authorize
    // call and the confirm call, not for a person to think in (`write-shapes.ts`'s
    // `WRITE_GRANT_TTL_MS`), so it is carried explicitly rather than left to the service's default:
    // the options object then says what the deployment actually grants.
    grantTtlMs: WRITE_GRANT_TTL_MS,
    // Null means "nothing was configured", which is NOT an empty table: an empty table answers L5
    // for every page, rule pages included, and would take every L1, L2 and L3 change past the forced
    // confirmation of `UC-KNOW-12` (`layer.ts:124-131`). A malformed entry throws out of here and
    // takes the boot with it, which is the loud direction: a dropped rule turns a rule page into L5
    // silently.
    layerRules: parseLayerRules(get('KB_WRITE_LAYER_RULES')) ?? DEFAULT_LAYER_RULES,
    feedbackCap: parseFeedbackCap(get('KB_WRITE_FEEDBACK_CAP')),
    codeRoots: parseCodeSearchRoots(get('CODE_SEARCH_ROOTS')),
    excusedRepositories: parseExcusedRepositories(get('KB_WRITE_EXCUSED_REPOSITORIES')),
  }
}

// Comma separated repository NAMES, the way a page spells them in its front matter, not paths: this
// list exists precisely for repositories no directory on this host answers to, so there is nothing
// to resolve and nothing to drop. Blanks are dropped and nothing else is validated, because a name
// that matches no recorded repository silences nothing and is not worth failing a boot over. Case is
// folded by the reader (`checks/run-checks.ts`), so it is not folded twice here.
function parseExcusedRepositories(raw: string | undefined): readonly string[] {
  return (raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

// `UC-KNOW-30`'s "configured cap", read here because the store must not read it itself: a store
// that did would answer one cap in a test and another in a deployment, and the number in the flag
// the user gets would depend on which of the two was right (`draft-store.ts`'s
// `InMemoryDraftStore.cap`).
//
// A configured zero is KEPT rather than replaced by the default. Zero means no feedback at all,
// which is a deployment somebody chose, and silently handing it a budget of ten would be the
// opposite of what they wrote down. Anything that is not a whole number at least zero -- blank,
// prose, a negative -- falls back, because there is no reading of it that is a cap.
function parseFeedbackCap(raw: string | undefined): number {
  return parseWholeNonNegativeEnv(raw, DEFAULT_FEEDBACK_CAP)
}

@Module({
  imports: [KbModule, DocReviewModule, SessionModule, NotificationModule],
  providers: [
    {
      provide: KB_WRITE_CONFIG,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): KbWriteConfig =>
        readKbWriteConfig((key) => cfg.get<string>(key)),
    },
    {
      // Durable where there is a database and in memory where there is none, which is the posture
      // `AuditStore` takes with the same optional pool: a deployment that has Postgres is one that
      // expects its rows to be there after a restart, and a unit test that binds no pool gets the
      // in-memory store and behaves exactly as before.
      //
      // What durability buys and what it does not, because the difference decides what a caller can
      // do after a restart: the chain, its rounds and its drafts come back, so the draft can still
      // be read, authorized and pushed; the WORKSPACE does not, because it is a directory on this
      // host's disk held in a map in the process that opened it, so `draft` and `feedback` still
      // raise `WorkspaceGoneError` for a chain that outlived its process (`pg-draft-store.ts` says
      // the same at length).
      provide: DRAFT_STORE,
      inject: [KB_WRITE_CONFIG, { token: PG_POOL, optional: true }],
      useFactory: (config: KbWriteConfig, pool?: Pool): DraftStorePort =>
        pool
          ? new PostgresDraftStore(pool, { cap: config.feedbackCap })
          : new InMemoryDraftStore({ cap: config.feedbackCap }),
    },
    {
      // Bound only when configured, refusing by name otherwise -- the shape
      // `harness.module.ts:293-320` uses for `UnavailableConfigWriter`. A deployment with no wiki
      // configuration still constructs this module and gets a port that says so
      // (`workspace.port.ts:20-35`), rather than a crash at bootstrap or a mock that hands out a
      // workspace nobody can push from.
      provide: WRITE_WORKSPACE,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings): WriteWorkspacePort =>
        reloadable<WriteWorkspacePort>({
          settings,
          keys: WORKSPACE_KEYS,
          label: 'KB wiki workspace',
          build: (env) => {
            const workspace = parseGitWorkspaceConfig((key) => env[key])
            return workspace
              ? { instance: new GitWorkspacePort(workspace), variant: 'real' }
              : {
                  instance: new UnavailableWorkspacePort(),
                  variant: 'unavailable',
                  reason: 'KB_WIKI_BASE_URL or KB_WRITE_WORKSPACE_ROOT unset',
                }
          },
          fallback: (reason) => ({
            instance: new UnavailableWorkspacePort(),
            variant: 'unavailable',
            reason,
          }),
        }),
    },
    {
      // The same posture, and a SEPARATE credential: reading a wiki and pushing one are two tokens
      // (plan decision 1), so a deployment can legitimately have the workspace bound and the writer
      // refusing. `parseGitlabWikiWriterConfig` also refuses a writer root that overlaps the agent
      // workspace root, which is plan 5.1 point 1 made impossible by construction rather than by
      // discipline (`gitlab-wiki-writer.ts:108-116`).
      //
      // Reloadable on its catalogued keys. The spend store outlives every rebuild: a writer rebuilt
      // after a settings save must still refuse a grant the previous one already consumed.
      provide: WIKI_WRITER,
      inject: [IntegrationSettings],
      useFactory: (settings: IntegrationSettings): WikiWriterPort => {
        const grants = new SingleUseGrants()
        return reloadable<WikiWriterPort>({
          settings,
          keys: WRITER_KEYS,
          label: 'KB wiki writer',
          build: (env) => {
            const writer = parseGitlabWikiWriterConfig((key) => env[key])
            return writer
              ? { instance: new GitlabWikiWriter(writer, { grants }), variant: 'real' }
              : {
                  instance: new UnavailableWikiWriter(),
                  variant: 'unavailable',
                  reason:
                    'KB_WIKI_BASE_URL, KB_WIKI_WRITE_ROOT, KB_WIKI_WRITE_TOKEN or ' +
                    'KB_WRITE_GRANT_SECRET unset, or KB_WIKI_WRITE_ROOT overlaps KB_WRITE_WORKSPACE_ROOT',
                }
          },
          fallback: (reason) => ({
            instance: new UnavailableWikiWriter(),
            variant: 'unavailable',
            reason,
          }),
        })
      },
    },
    {
      // `WP-40.6`. The stand-in it replaces refused by name rather than approving, which is what
      // kept this gate from silently passing everything while the reviewer did not exist. The agent
      // keeps that property for the case that outlives the stand-in: a deployment with no model
      // bound still refuses, with a message naming the seam rather than a package.
      provide: DOC_REVIEW,
      useExisting: DocReviewAgent,
    },
    {
      // The scan of `W-59`: drift candidates and dangling code references, delivered to the
      // knowledge-base owner of each wiki `kb-owners.json` lists. It runs only when the driver is
      // switched on (`KB_FRESHNESS_SCAN_MINUTES`).
      provide: FreshnessScanService,
      inject: [WRITE_CORPUS, KB_STORE, KB_WRITE_CONFIG, NOTIFICATION_PORT, AuditStore],
      useFactory: (
        corpus: WriteCorpusPort,
        store: KbStore,
        config: KbWriteConfig,
        notifications: NotificationPort,
        audit: AuditStore,
      ) =>
        new FreshnessScanService({
          owners: loadKbOwners(),
          corpus,
          // `sourceLastModified` is when the index first stored the page's current text, not a
          // git edit time (gitlab-wiki-source-reader.ts); the audit row says so (editedAtBasis).
          lastEdited: async (wiki, path) =>
            (await store.get(wikiDocumentId(wiki, path)))?.sourceLastModified,
          roots: config.codeRoots,
          probe: new GitCliProbe(),
          notifications,
          audit,
        }),
    },
    {
      // The caches that exist: the session's resolved memory pages and its record of served
      // guidelines (`harness/session/session-knowledge-cache.ts`).
      provide: KNOWLEDGE_CACHE,
      useExisting: SessionKnowledgeCache,
    },
    {
      // THE ONE READER of a stored wiki page, for the draft chain, the event backstop and the memory
      // read alike. It takes the shared table rather than defaulting its own, so the page a check
      // judges and the page the gate classified are in the same layer (`write-corpus.ts`'s
      // `KbStoreWriteCorpus` constructor).
      provide: WRITE_CORPUS,
      inject: [KB_STORE, KB_WRITE_CONFIG],
      useFactory: (store: KbStore, config: KbWriteConfig) =>
        new KbStoreWriteCorpus(store, config.layerRules),
    },
    {
      provide: WRITE_GATE_OPTIONS,
      inject: [KB_WRITE_CONFIG, IntegrationSettings],
      useFactory: (config: KbWriteConfig, settings: IntegrationSettings): WriteGateOptions => ({
        grantSecret: config.grantSecret,
        grantTtlMs: config.grantTtlMs,
        layerRules: config.layerRules,
        // Read per call: the gate reads `options.generalWiki` when it builds a draft.
        get generalWiki() {
          return generalWikiOf(settings)
        },
        // The estate the gate names a foreign repository against. It reaches no blocking check:
        // the repository half of the code-path record warns rather than refuses since the ruling of
        // 2026-09-17, and `runMechanicalChecks` is not handed an estate at all any more. What reads
        // this is `authorize`, which puts the remark into the audit row a person sees before the
        // write goes through, because the event backstop cannot reach anybody here: its trigger is
        // the wiki webhook and `KB_WIKI_WEBHOOK_SECRET` is unset in this deployment.
        codeRoots: config.codeRoots,
        excusedRepositories: config.excusedRepositories,
      }),
    },
    {
      // The receipt secret IS the grant secret, and it has to be: a receipt verified under a
      // different secret than it was signed with is not a weaker check, it is one that fails on
      // every authorized write (`wiki-event.service.ts`'s `GRANT_SECRET_SETTING`).
      //
      // No layer table here, and that is not an omission: the event receiver derives a landed page's
      // layer through `WRITE_CORPUS`, which already holds the shared one, so a copy on these options
      // would be exactly the second answer this module exists to avoid
      // (`wiki-event.service.ts`'s `WikiEventOptions`, the note where a layer table would go).
      //
      // The general wiki, by contrast, IS on both options objects, and it is the same value from
      // this one config: the corpus reader cannot hold it, because which wikis a page is compared
      // against is a property of the DRAFT (or the event) and not of the reader. Handing the two
      // runs different general wikis would let the backstop clear a page the gate would have
      // refused, which is the one thing "the backstop and not the gate"
      // (know-knowledge-and-context-architecture.md:644-645) forbids.
      //
      // The code roots are on both options objects and they are the same array from this one
      // config, but NOT for the reason above and no longer to keep a refusal consistent: the
      // repository half of the code-path check refuses nothing anywhere since the ruling of
      // 2026-09-17. What one estate buys is that the two places a person can meet this remark, the
      // audit row of an authorize and the report on a landed page, call the same names foreign. Two
      // estates would have an operator silence a page in one report and keep hearing about it in the
      // other, which is the same one-fact-two-answers this module exists to prevent.
      provide: WIKI_EVENT_OPTIONS,
      inject: [KB_WRITE_CONFIG, IntegrationSettings],
      useFactory: (config: KbWriteConfig, settings: IntegrationSettings): WikiEventOptions => ({
        receiptSecret: config.grantSecret,
        get generalWiki() {
          return generalWikiOf(settings)
        },
        // The estate a recorded repository is resolved against, see above. An unconfigured
        // deployment hands over an empty list and the check stays quiet, which is what it did
        // before the repository half existed at all.
        codeRoots: config.codeRoots,
        // And the names taken out of that judgement on purpose, from the same config for the same
        // reason as the roots themselves.
        excusedRepositories: config.excusedRepositories,
      }),
    },
    WriteGateService,
    WikiEventService,
  ],
  // `WriteGateService` and `WRITE_CORPUS` are the two the documentation agent is wired to
  // (`WP-40.5`). `DocAgentService` injects `WriteGateService` by class token and `WRITE_CORPUS` by
  // symbol, and a core module cannot import an app module, so the app module under
  // `src/doc-agent-api/` imports THIS module and the container resolves both from here.
  //
  // The gate's own collaborators stay unexported: `DRAFT_STORE`, `WRITE_WORKSPACE`, `WIKI_WRITER`,
  // `WRITE_GATE_OPTIONS` and `KB_WRITE_CONFIG` exist so that ONE gate stands over one store, and a
  // second module binding a second gate over the same store would be two answers to the feedback cap
  // of `UC-KNOW-30` and two grant minters over one secret.
  //
  // `WikiEventService` and `FreshnessScanService` are what `KbApiModule`'s
  // event receiver and freshness driver are built over. They are services over the
  // one gate and the one configuration, not collaborators a second gate could be bound from.
  exports: [
    WriteGateService,
    WRITE_CORPUS,
    WikiEventService,
    FreshnessScanService,
  ],
})
export class KbWriteModule implements OnApplicationBootstrap {
  constructor(@Inject(DRAFT_STORE) private readonly drafts: DraftStorePort) {}

  async onApplicationBootstrap(): Promise<void> {
    // The tables of the durable store, once, here rather than inside the store's own methods: a
    // `create table if not exists` in front of every read is a round trip per call, and a store
    // that provisioned itself lazily would first fail the call that happened to be first.
    // `instanceof` rather than a method on the port, because provisioning is not something every
    // implementation of this port has to promise (`draft-store.ts` states that rule for itself).
    if (this.drafts instanceof PostgresDraftStore) {
      await this.drafts.ensureTables()
    }
  }
}
