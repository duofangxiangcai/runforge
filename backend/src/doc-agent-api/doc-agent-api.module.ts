import { newTickId, withLogContext } from '../core/logging/log-context'
import { runsWorkerDrivers } from '../core/app-role'
import { randomUUID } from 'node:crypto'
import {
  Inject,
  Logger,
  Module,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import {
  ABANDON_NOTICES,
  InMemoryAbandonNotices,
  type AbandonNoticePort,
} from '../core/docs/agent/abandon-notice'
import { PostgresAbandonNotices } from '../core/docs/agent/pg-abandon-notice'
import { AnswerLane } from '../core/docs/agent/answer'
import { CODE_ANALYSIS } from '../core/docs/agent/code-analysis.port'
import { analysisTimeoutMsOf, CliCodeAnalysis } from '../core/docs/agent/cli-code-analysis'
import { DOC_AGENT_ACTIONS } from '../core/docs/agent/doc-agent-actions'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import {
  DOC_AGENT_OPTIONS,
  modelIdleMsOf,
  parseProjectWikis,
  modelTimeoutMsOf,
  runTtlMsOf,
  type DocAgentOptions,
} from '../core/docs/agent/doc-agent.options'
import { PostgresRunStore } from '../core/docs/agent/pg-run-store'
import { InMemoryRunStore, RUN_STORE, type RunStorePort } from '../core/docs/agent/run-store'
import { NodeWorkspaceFiles } from '../core/docs/agent/workspace-files'
import { reapWorkspaces, workspaceMaxAgeMsOf } from '../core/docs/agent/workspace-reaper'
import { repositoryNameOf } from '../core/docs/agent/repositories'
import { parseCodeSearchRoots } from '../core/kb/answer/code-search-config'
import { GENERAL_WIKI } from '../core/kb/write/layer'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { GovernanceService } from '../core/governance/governance.service'
import { KbModule } from '../core/kb/kb.module'
import { KbWriteModule } from '../core/kb/write/kb-write.module'
import { TextGenModule } from '../core/textgen/textgen.module'
import { AgentRegisterModule } from '../runtime/agt/agent-register.module'
import {
  admittedTextGeneration,
  type TextGenerator,
} from '../runtime/agt/admitted-text-generation'
import { IN_PROCESS_AGENTS } from '../runtime/agt/in-process-agents'
import { WriteGateService } from '../core/kb/write/write-gate.service'
import { NotificationModule } from '../notification/notification.module'
import { NOTIFICATION_PORT, type NotificationPort } from '../notification/notification.port'
import { DocAgentController } from './doc-agent.controller'
import { errorMessage } from '../core/util/error-message'

// The app-level wiring of the documentation agent (`WP-40.5`). The agent itself is pure functions
// plus one service under `core/docs/agent/`, and NOTHING there imports `src/kb-api/**`: the write path
// reaches it as injected providers, and this module is where they are bound, the way `kb-write.module.ts`
// binds `DOC_REVIEW` to an agent that lives in another module.
//
// A plain module and not a dynamic one. `KbWriteModule` exports `WriteGateService` and
// `WRITE_CORPUS`, so importing it is all the wiring the container needs; handing the two in as a
// provider list would be a second declaration of which gate the agent talks to.
//
// `DocsModule` is deliberately NOT imported, on its own recorded grounds: its factories run before
// `onModuleInit` provisions credentials, and one that throws aborts the whole bootstrap rather than
// this feature.

// The parsed `CODE_SEARCH_ROOTS`, once, for the two providers below that read them: the code
// analysis reads the DIRECTORIES and the agent's options carry their NAMES as the systems this
// deployment can document. Module-local, because nothing outside this file binds it.
//
// ONE PARSE, because `parseCodeSearchRoots` drops a root whose directory is gone and throws on a
// relative one, so two calls are two answers to "which repositories does this deployment have" that
// can part company. The scope the model may read and the systems the agent offers a person must be
// the same list.
const CODE_SEARCH_ROOTS = Symbol('CODE_SEARCH_ROOTS')

// How often the workspace root is walked. An hour, the same cadence `RequirementModule` sweeps its
// own workspaces at and for the same reason: the thing being reclaimed is disk measured in days, so
// a tighter interval buys nothing and a looser one is a pass an operator never sees happen.
//
// `setInterval` in the module, not a second scheduler. `kb.module.ts`, `workflow.module.ts` and
// `requirement.module.ts` all do exactly this, and `RequirementModule` says in as many words: do
// not add a second scheduler.
const WORKSPACE_REAP_INTERVAL_MS = 60 * 60 * 1000

@Module({
  // NotificationModule: the abandon-notice producer below publishes through NOTIFICATION_PORT
  // (WP-40.10), alongside its own in-process inbox that `GET /docs-agent/notices` still reads.
  // `AgentRegisterModule` (@Global): the documentation agent's admitted text generation. Every module
  // that injects from it imports it, so a module compiled without the app still resolves it.
  imports: [KbModule, KbWriteModule, TextGenModule, NotificationModule, AgentRegisterModule],
  providers: [
    {
      provide: CODE_SEARCH_ROOTS,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): string[] =>
        parseCodeSearchRoots(cfg.get<string>('CODE_SEARCH_ROOTS')),
    },
    {
      provide: DOC_AGENT_OPTIONS,
      inject: [ConfigService, CODE_SEARCH_ROOTS, IntegrationSettings],
      useFactory: (
        cfg: ConfigService,
        roots: string[],
        settings: IntegrationSettings,
      ): DocAgentOptions => {
        // A malformed environment value still stops the boot. A page value was validated by the same
        // parser when it was saved, so the per-call parse below cannot meet a malformed one.
        parseProjectWikis(cfg.get<string>('KB_PROJECT_WIKIS'))
        return {
          // Both wikis are catalogued integration settings, so they are read per call: a page save
          // moves them without a restart (the service reads `options.wiki` and `options.projectWikis`
          // at each use).
          //
          // The wiki this deployment documents into. `KB_WRITE_GENERAL_WIKI` is the write path's own
          // variable, so the agent and the gate cannot be pointed at two different wikis, and the
          // fallback is the same `GENERAL_WIKI` the write path falls back to.
          get wiki() {
            return settings.get('KB_WRITE_GENERAL_WIKI') ?? GENERAL_WIKI
          },
          // The wiki of each project, `project=wiki,...`. A request naming a project drafts there.
          get projectWikis() {
            return parseProjectWikis(settings.get('KB_PROJECT_WIKIS'))
          },
          // Milliseconds, under one name, with the default declared once beside `expiredRuns`. A run
          // gone quiet past it has its chain disposed and the end reported to the person who asked.
          //
          // WHEN A SWEEP RUNS, and that used to be never: `DocAgentService.sweep` had no caller in
          // the production code, so this value was parsed, injected and read by nothing. It is
          // applied today by `POST /docs-agent/sweep`, which an operator triggers; the schedule that
          // would apply it without one is still `WP-40.7`'s. So a deployment that lowers this number
          // is lowering the age at which the next sweep collects a run, not arranging for one.
          runTtlMs: runTtlMsOf(cfg.get<string>('DOC_AGENT_RUN_TTL_MS')),
          // The budget for one model call of this agent. The default is stated beside the measurement
          // it comes from; this variable moves it for a deployment whose pages are longer or whose
          // model is slower.
          modelTimeoutMs: modelTimeoutMsOf(cfg.get<string>('DOC_AGENT_MODEL_TIMEOUT_MS')),
          // How long one call may say nothing. The ceiling above stops a runaway; this stops a CLI
          // that is wedged, which is the failure a budget is actually for.
          modelIdleMs: modelIdleMsOf(cfg.get<string>('DOC_AGENT_MODEL_IDLE_MS')),
          // The systems this deployment can document, beside the ones its pages record. They are the
          // NAMES of the same roots the code analysis reads, so the agent offers a person exactly the
          // repositories it could afterwards be sent into.
          //
          // NOT ENOUGH ON ITS OWN for `UC-DOCAG-3`'s question. That question needs TWO candidates,
          // and so two names across all three sources of `known`; a deployment whose pages declare
          // nothing and whose `CODE_SEARCH_ROOTS` names one directory offers exactly one name, which
          // is settled without anybody being asked. That is this deployment, measured. The source
          // that would supply a second name here is a reader for the write wiki, and none exists
          // (`pages.ts`); `doc-agent.options.ts` states the whole of the condition.
          codeRepositories: roots.map(repositoryNameOf),
          // The clock and the ids are handed to the service rather than read inside it, so a test can
          // run a sweep at a chosen instant without waiting for one.
          now: () => Date.now(),
          newRunId: () => randomUUID(),
        }
      },
    },
    {
      // The code-reading channel of `UC-DOCAG-2`'s third scenario. It runs over
      // `generateInWorkspace`, which grants Read, Grep and Glob only, so the model cannot write and
      // code applies every change. The roots are the ones the answer path already reads, so the
      // range the agent can reach is the range the operators configured once. With no root
      // configured the port reports unavailable BY NAME instead of authoring a page from nothing.
      //
      // The analysis is part of the documentation agent's own run, so its model calls are admitted
      // under that agent's register row (UC-OPS-11), the same facade the service itself is handed.
      provide: CODE_ANALYSIS,
      inject: [
        admittedTextGeneration(IN_PROCESS_AGENTS.documentation),
        CODE_SEARCH_ROOTS,
        ConfigService,
      ],
      useFactory: (textgen: TextGenerator, roots: string[], cfg: ConfigService) =>
        new CliCodeAnalysis(
          textgen,
          roots,
          // Per repository. The default is stated in `cli-code-analysis.ts` beside the measurement
          // it comes from; this variable moves it for a deployment whose repositories are larger.
          analysisTimeoutMsOf(cfg.get<string>('CODE_ANALYSIS_TIMEOUT_MS')),
        ),
    },
    {
      // Durable where there is a database and in memory where there is none, the same switch the
      // draft store beside it takes: the two are one lifecycle, and a run that outlived a restart
      // pointing at a draft that did not would be worse than neither surviving.
      //
      // The limit it does NOT lift: a run is also the handle for a workspace, which is a directory
      // on THIS host's disk, so a row shared between two instances would let one of them answer for
      // a run whose clone the other holds (`WorkspaceGoneError`). What this buys is the restart of
      // one instance, not a second one.
      provide: RUN_STORE,
      inject: [{ token: PG_POOL, optional: true }],
      useFactory: (pool?: Pool): RunStorePort =>
        pool ? new PostgresRunStore(pool) : new InMemoryRunStore(),
    },
    {
      // For the same reason, and one step further: a notice is about a run this process held, so a
      // notice another instance could read would name a chain it cannot address. The page that
      // renders the inbox is `WP-39.10`.
      //
      // A factory, not a bare `useClass`: `InMemoryAbandonNotices` has no `@Injectable()` decorator,
      // so TypeScript emits no `design:paramtypes` for it and Nest resolves its constructor with
      // zero arguments — the same pitfall `notification.module.ts` documents for `TeamsSender`'s
      // `fetchImpl`. `new InMemoryAbandonNotices({ notifications })` sidesteps reflection for that
      // parameter and lets `now` keep its own default.
      //
      // Durable where there is a database, like the run store beside it (WP-41.19): the notice that
      // tells a developer their draft expired must outlive the restart that may have ended it.
      provide: ABANDON_NOTICES,
      inject: [NOTIFICATION_PORT, { token: PG_POOL, optional: true }],
      useFactory: (notifications: NotificationPort, pool?: Pool): AbandonNoticePort =>
        pool
          ? new PostgresAbandonNotices(pool, { notifications })
          : new InMemoryAbandonNotices({ notifications }),
    },
    // The file half of the workspace, by class token so no second token is minted for one
    // implementation. The service's field is typed as the port, which is what keeps `node:fs` out
    // of it and the containment guard of `workspaceFile` in front of every write.
    NodeWorkspaceFiles,
    // The answer lane of `UC-DOCAG-7`, which is where `ANSWER_GENERATOR` is injected. One lane, so
    // one offer sentence and one place that holds a generator.
    AnswerLane,
    DocAgentService,
  ],
  // The page front end. It arrives with the registration below, because an action that is not on
  // the bounded-write allow-list is a route that 403s forever, and the list belongs beside the
  // routes it admits.
  controllers: [DocAgentController],
  // For the page front end and the MCP lane alike (Tasks 26 and 27), which build over this one
  // service. Two services would be two run stores, two sweeps and two answers to every forced class.
  exports: [DocAgentService],
})
export class DocAgentApiModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DocAgentApiModule.name)
  private reapTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly governance: GovernanceService,
    @Inject(RUN_STORE) private readonly runs: RunStorePort,
    private readonly config: ConfigService,
    private readonly gate: WriteGateService,
    @Optional() @Inject(ABANDON_NOTICES) private readonly notices?: AbandonNoticePort,
  ) {}

  // The six write verbs of `DocAgentController`, from the one constant both transports read. The
  // seventh, `notices`, is a READ and is deliberately absent: the allow-list is what the envelope
  // consults for `write: true` calls only, so registering a read would widen the list for nothing.
  //
  // `sweep` is the newest of the six and the one that is not a request of a person about their own
  // work: it ends every run that has gone quiet. It is registered here like the rest, because an
  // action the allow-list never received is a route that 403s forever whatever its own role check
  // says; the role check is the controller's and it is a second gate in front of this one.
  //
  // `onApplicationBootstrap` and not the constructor, for the reason the neighbours give: the
  // allow-list has to be extended once the container is built, not while it is building.
  async onApplicationBootstrap(): Promise<void> {
    this.governance.registerWrite(
      DOC_AGENT_ACTIONS.request,
      DOC_AGENT_ACTIONS.answer,
      DOC_AGENT_ACTIONS.feedback,
      DOC_AGENT_ACTIONS.authorize,
      DOC_AGENT_ACTIONS.cancel,
      DOC_AGENT_ACTIONS.sweep,
    )
    // The table of the durable store, once, for the reason `KbWriteModule` gives beside the draft
    // store's: a `create table if not exists` in front of every read is a round trip per call.
    if (this.runs instanceof PostgresRunStore) {
      await this.runs.ensureTables()
    }
    if (this.notices instanceof PostgresAbandonNotices) {
      await this.notices.ensureTables()
    }
    await this.startWorkspaceReaper()
  }

  onApplicationShutdown(): void {
    if (this.reapTimer) {
      clearInterval(this.reapTimer)
      this.reapTimer = null
    }
  }

  /**
   * The disk half of the lifecycle: a pass at startup and one every hour after it.
   *
   * WHY IT IS HERE AND NOT BESIDE THE SWEEP. `DocAgentService.sweep` ends RUNS, and it reaches a
   * clone only through the run that names one, so a run whose record is gone leaves its directory
   * behind for good. MEASURED on 2026-09-18: thirty-six clones had accumulated on the deployment
   * over eight days and nothing in this process could remove any of them. This pass is keyed on the
   * DIRECTORY instead, so it holds when nothing remembers (`workspace-reaper.ts`).
   *
   * The startup pass is AWAITED rather than fired and forgotten. It is one shallow walk of one
   * directory, it finishes before the first request can open a chain under that root, and an
   * awaited pass is one a test can assert actually ran; the hourly passes after it are not awaited
   * by anyone, which is what the timer is for.
   */
  private async startWorkspaceReaper(): Promise<void> {
    // The root the write path clones into, from the write path's own variable, so the reaper and
    // the workspaces cannot be pointed at two different directories. Unset is a deployment with no
    // wiki write channel at all, and it is said out loud once rather than passed over: an operator
    // watching that directory has to be able to tell "nothing to reap" from "the reaper is off".
    const root = this.config.get<string>('KB_WRITE_WORKSPACE_ROOT')?.trim()
    if (!root) {
      this.logger.log('no KB_WRITE_WORKSPACE_ROOT is configured, so no workspace clone is reaped')
      return
    }
    const maxAgeMs = workspaceMaxAgeMsOf(this.config.get<string>('KB_WRITE_WORKSPACE_MAX_AGE_MS'))
    const runTtlMs = runTtlMsOf(this.config.get<string>('DOC_AGENT_RUN_TTL_MS'))
    if (maxAgeMs <= runTtlMs) {
      // Not clamped, because an operator who set both deserves to be told rather than overruled,
      // and the floor in `workspaceMaxAgeMsOf` already stops the value that destroys work. What
      // this configuration costs is real though: a draft is untouched while its person decides, and
      // the sweep gives them `DOC_AGENT_RUN_TTL_MS` to decide in.
      this.logger.warn(
        `KB_WRITE_WORKSPACE_MAX_AGE_MS (${maxAgeMs} ms) is not above DOC_AGENT_RUN_TTL_MS ` +
          `(${runTtlMs} ms), so a clone can be reaped while its run still waits to be authorized`,
      )
    }
    if (!runsWorkerDrivers()) return // the workspace reaper is worker work (APP_ROLE)
    const tick = (): Promise<void> =>
      withLogContext({ reqId: newTickId('doc-agent-reaper') }, () => this.reapOnce(root, maxAgeMs))
    await tick()
    this.reapTimer = setInterval(() => void tick(), WORKSPACE_REAP_INTERVAL_MS)
    // `unref` as well as the shutdown hook below: the hook runs on a signal (`main.ts` enables Nest's
    // shutdown hooks), but a process that ends any other way must not be held open by an hourly timer.
    this.reapTimer.unref?.()
  }

  /**
   * One pass, and one line saying what it did.
   *
   * ALWAYS A LINE, including the pass that removed nothing. The finding this closes is not only
   * that the clones accumulated: it is that the operator had no way to find out that thirty of them
   * existed. A reaper that reports only when it acts leaves the same blind spot one size smaller.
   *
   * The count does NOT reach the sweep's own report (`SweepOutcome`), and that is a boundary rather
   * than an omission: the field would have to be rendered by `DocAgentService.sweep` and the
   * controller's route, neither of which is this change's to touch.
   */
  private async reapOnce(root: string, maxAgeMs: number): Promise<void> {
    try {
      const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs })
      // Disk is gone, so the gate's in-memory hold goes with it (L-O18): the removed names ARE chain ids.
      for (const chain of outcome.removed) {
        this.gate.release(chain)
      }
      const removed = outcome.removed.length
      this.logger.log(
        `workspace reap over ${root}: removed ${removed}, kept ${outcome.kept}, ` +
          `left alone ${outcome.skipped}, failed ${outcome.failed.length} ` +
          `(older than ${maxAgeMs} ms)${removed > 0 ? `: ${outcome.removed.join(', ')}` : ''}`,
      )
      for (const failure of outcome.failed) {
        this.logger.warn(`workspace ${failure.dir} was not reaped: ${failure.detail}`)
      }
    } catch (error) {
      // A pass that throws must not take the bootstrap, or the interval callback, down with it.
      this.logger.warn(`workspace reap over ${root} failed: ${errorMessage(error)}`)
    }
  }
}
