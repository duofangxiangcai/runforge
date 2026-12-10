import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { AuditStore } from '../core/audit/audit.store'
import { ABANDON_NOTICES, InMemoryAbandonNotices } from '../core/docs/agent/abandon-notice'
import { PostgresAbandonNotices } from '../core/docs/agent/pg-abandon-notice'
import { AnswerLane } from '../core/docs/agent/answer'
import { CODE_ANALYSIS } from '../core/docs/agent/code-analysis.port'
import { AgentRegisterModule } from '../runtime/agt/agent-register.module'
import { DOC_AGENT_ACTIONS } from '../core/docs/agent/doc-agent-actions'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import { GovernanceService } from '../core/governance/governance.service'
import { GENERAL_WIKI } from '../core/kb/write/layer'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { DOC_AGENT_OPTIONS, type DocAgentOptions } from '../core/docs/agent/doc-agent.options'
import { DEFAULT_RUN_TTL_MS } from '../core/docs/agent/draft-lifecycle'
import { PostgresRunStore } from '../core/docs/agent/pg-run-store'
import { InMemoryRunStore, RUN_STORE } from '../core/docs/agent/run-store'
import { PG_POOL } from '../core/db/database.module'
import { NodeWorkspaceFiles } from '../core/docs/agent/workspace-files'
import { KbModule } from '../core/kb/kb.module'
import { KbWriteModule } from '../core/kb/write/kb-write.module'
import { TextGenModule } from '../core/textgen/textgen.module'
import { NotificationModule } from '../notification/notification.module'
import { NOTIFICATION_PORT } from '../notification/notification.port'
import { DocAgentApiModule } from './doc-agent-api.module'

// Nothing here boots the DI graph, for the reason `src/kb-api/kb-api.module.spec.ts` gives about
// its own: a boot test would need `CoreModule`, whose `AuthAccountStore` talks to a real Postgres,
// so on a machine without a database every assertion would early-return and the wiring would look
// covered while nothing ran. This reads the module's own metadata and calls the REAL factories with
// a fake `ConfigService`, which is where a dropped provider or a drifted variable name becomes
// visible.

const providers = (): unknown[] =>
  (Reflect.getMetadata('providers', DocAgentApiModule) ?? []) as unknown[]

const tokens = (): unknown[] =>
  providers().map((provider) =>
    typeof provider === 'object' && provider !== null && 'provide' in provider
      ? (provider as { provide: unknown }).provide
      : provider,
  )

const factoryFor = (token: unknown) =>
  providers().find(
    (provider): provider is { provide: unknown; useFactory: (...args: unknown[]) => unknown } =>
      typeof provider === 'object' &&
      provider !== null &&
      'provide' in provider &&
      (provider as { provide: unknown }).provide === token &&
      'useFactory' in provider,
  )

const providerFor = (token: unknown): { inject?: unknown[] } =>
  providers().find(
    (provider) =>
      typeof provider === 'object' &&
      provider !== null &&
      'provide' in provider &&
      (provider as { provide: unknown }).provide === token,
  ) as { inject?: unknown[] }

const cfg = (values: Record<string, string>) => ({ get: (key: string) => values[key] }) as never

// A deployment with no repository configured, which is a real one: the code analysis then reports
// unavailable by name and the agent offers no system of its own.
const NO_ROOTS = [] as never

describe('DocAgentApiModule', () => {
  it('imports the core knowledge module, the KB write module, the text generator and the notification centre', () => {
    // `KbModule` carries `KbReadService` and `ANSWER_GENERATOR`; `KbWriteModule` carries the two
    // write-path providers the agent injects. `DocsModule` is deliberately absent: its factories
    // run before `onModuleInit` provisions credentials, and one that throws aborts the whole
    // bootstrap rather than this feature. `NotificationModule` (WP-40.10) is what makes
    // NOTIFICATION_PORT resolvable for the ABANDON_NOTICES factory below.
    expect(Reflect.getMetadata('imports', DocAgentApiModule)).toEqual([
      KbModule,
      KbWriteModule,
      TextGenModule,
      NotificationModule,
      AgentRegisterModule,
    ])
  })

  it('provides the service, its ports and the lane it answers through', () => {
    expect(tokens()).toEqual(
      expect.arrayContaining([
        DOC_AGENT_OPTIONS,
        CODE_ANALYSIS,
        ABANDON_NOTICES,
        RUN_STORE,
        NodeWorkspaceFiles,
        AnswerLane,
        DocAgentService,
      ]),
    )
  })

  // A write action the allow-list never received is a route that 403s forever, whatever the route
  // itself checks, so the registration is what makes each of the six reachable at all. `sweep` is
  // the newest of them and the reason this case exists: `DocAgentService.sweep` had no caller in
  // the production code, so the TTL was read by nothing, no run ever expired and the abandon inbox
  // could only ever answer `[]`. `notices` is the seventh route and a READ, and it stays off.
  it('registers the six write verbs of the controller, and not the read beside them', async () => {
    const governance = new GovernanceService(new AuditStore())
    const module = new DocAgentApiModule(governance, new InMemoryRunStore(), cfg({}), {} as never)
    await module.onApplicationBootstrap()
    module.onApplicationShutdown()
    const allowed = Object.values(DOC_AGENT_ACTIONS).filter((action) =>
      governance.isWriteAllowed(action),
    )
    expect(allowed).toEqual([
      DOC_AGENT_ACTIONS.request,
      DOC_AGENT_ACTIONS.answer,
      DOC_AGENT_ACTIONS.feedback,
      DOC_AGENT_ACTIONS.authorize,
      DOC_AGENT_ACTIONS.cancel,
      DOC_AGENT_ACTIONS.sweep,
    ])
    expect(governance.isWriteAllowed(DOC_AGENT_ACTIONS.notices)).toBe(false)
  })

  it('exports the service alone, so both front ends reach one agent', () => {
    // Two services would be two run stores, two sweeps and two answers to every forced class.
    expect(Reflect.getMetadata('exports', DocAgentApiModule)).toEqual([DocAgentService])
  })

  it('reads the run expiry in milliseconds, under the one name the plan uses', () => {
    const factory = factoryFor(DOC_AGENT_OPTIONS)
    const options = factory?.useFactory(
      cfg({ DOC_AGENT_RUN_TTL_MS: '900000' }),
      NO_ROOTS,
    ) as DocAgentOptions
    expect(options.runTtlMs).toBe(900_000)
  })

  // E6: both wikis are catalogued, so a page save moves them at the next call, without a restart.
  it('reads the general and the project wikis per call from the integration settings', () => {
    const settings = new IntegrationSettings([], {})
    const options = factoryFor(DOC_AGENT_OPTIONS)?.useFactory(
      cfg({}),
      NO_ROOTS,
      settings,
    ) as DocAgentOptions
    expect(options.wiki).toBe(GENERAL_WIKI)
    expect(options.projectWikis).toEqual({})
    const at = { updatedAt: '2026-10-21T00:00:00.000Z', updatedBy: 'admin' }
    settings.apply({ key: 'KB_WRITE_GENERAL_WIKI', value: 'workbench-demo/general-wiki', ...at })
    settings.apply({ key: 'KB_PROJECT_WIKIS', value: 'tv=workbench-demo/tv-wiki', ...at })
    expect(options.wiki).toBe('workbench-demo/general-wiki')
    expect(options.projectWikis).toEqual({ tv: 'workbench-demo/tv-wiki' })
  })

  it('still stops the boot on a malformed KB_PROJECT_WIKIS in the environment', () => {
    expect(() =>
      factoryFor(DOC_AGENT_OPTIONS)?.useFactory(
        cfg({ KB_PROJECT_WIKIS: 'tv' }),
        NO_ROOTS,
        new IntegrationSettings([], {}),
      ),
    ).toThrow('is not project=wiki')
  })

  it('falls back to the named default for a value that is not a positive number', () => {
    const factory = factoryFor(DOC_AGENT_OPTIONS)
    for (const raw of ['', 'a lifetime', '-1', '0']) {
      const options = factory?.useFactory(
        cfg({ DOC_AGENT_RUN_TTL_MS: raw }),
        NO_ROOTS,
      ) as DocAgentOptions
      expect(options.runTtlMs).toBe(DEFAULT_RUN_TTL_MS)
    }
  })

  // The systems the agent may offer a person when a request could mean more than one of them
  // (`UC-DOCAG-3`). They are the NAMES of the configured roots, because that is what a page writes
  // into its code-path record and what a person types; the directories stay with the code analysis.
  //
  // A NECESSARY SOURCE AND NOT A SUFFICIENT ONE, which is why this case asserts two names and not
  // one: the ask-back needs two candidates, and a deployment with a single configured root and no
  // page-declared system reaches one and is settled silently. `doc-agent.options.ts` states the
  // condition and what is missing to meet it.
  it('carries the repositories it is pointed at onto the agent, by name', () => {
    const factory = factoryFor(DOC_AGENT_OPTIONS)
    const roots = ['/srv/code/sampleapp-core', 'C:\\Projects\\ai-workbench'] as never
    const options = factory?.useFactory(cfg({}), roots) as DocAgentOptions
    expect(options.codeRepositories).toEqual(['sampleapp-core', 'ai-workbench'])
  })

  // ONE PARSE for both readers, so the systems the agent offers a person and the directories the
  // analysis may read cannot part company: `parseCodeSearchRoots` drops a root whose directory is
  // gone, and two calls would be two answers to which repositories this deployment has.
  it('parses the configured roots once and hands that one list to both readers', () => {
    const shared = (providerFor(DOC_AGENT_OPTIONS).inject ?? [])[1]
    expect(shared).toBeDefined()
    expect(providerFor(CODE_ANALYSIS).inject).toContain(shared)

    // The directory this test runs in exists, which is the one thing the parse checks besides the
    // shape of the value; a root that is gone is dropped, and it has to be dropped for both.
    const parsed = factoryFor(shared)?.useFactory(cfg({ CODE_SEARCH_ROOTS: process.cwd() }))
    expect(parsed).toEqual([process.cwd()])
  })

  it('binds the code analysis to the roots the answer path already reads', () => {
    const factory = factoryFor(CODE_ANALYSIS)
    const textgen = {} as never
    // No root configured is a real deployment: the port then reports unavailable BY NAME rather
    // than authoring a page from nothing.
    expect(factory?.useFactory(textgen, NO_ROOTS, cfg({}))).toBeDefined()
  })

  // Durable where there is a database and in memory where there is none, the same switch the draft
  // store takes: the two are one lifecycle, and a run that outlived a restart pointing at a draft
  // that did not would be worse than neither surviving.
  it('holds the runs in Postgres when a pool is bound and in this process when none is', () => {
    const runs = providers().find(
      (provider) =>
        typeof provider === 'object' &&
        provider !== null &&
        'provide' in provider &&
        (provider as { provide: unknown }).provide === RUN_STORE,
    ) as { inject?: unknown[]; useFactory: (pool?: Pool) => unknown }
    // The optional form, so a deployment without `DatabaseModule` still constructs this module
    // rather than failing to resolve a token nothing bound.
    expect(runs.inject).toEqual([{ token: PG_POOL, optional: true }])
    expect(runs.useFactory({} as Pool)).toBeInstanceOf(PostgresRunStore)
    expect(runs.useFactory()).toBeInstanceOf(InMemoryRunStore)
  })

  // The notices live in Postgres when there is a pool (WP-41.19) and in this process when there is
  // not. Either way a notice names a run THIS process held. It is
  // also, since WP-40.10, wired to publish through the unified notification centre — a factory
  // (not `useClass`) so NOTIFICATION_PORT reaches its constructor without tripping the
  // `design:paramtypes` reflection pitfall `notification.module.ts` documents for `TeamsSender`.
  it('holds the abandon notices durably with a pool, in process without, wired to publish', () => {
    const notices = providers().find(
      (provider) =>
        typeof provider === 'object' &&
        provider !== null &&
        'provide' in provider &&
        (provider as { provide: unknown }).provide === ABANDON_NOTICES,
    ) as { inject?: unknown[]; useFactory?: (notifications: unknown, pool?: unknown) => unknown }
    expect(notices.inject).toEqual([NOTIFICATION_PORT, { token: PG_POOL, optional: true }])
    const publish = jest.fn()
    expect(notices.useFactory?.({ publish })).toBeInstanceOf(InMemoryAbandonNotices)
    expect(notices.useFactory?.({ publish }, {})).toBeInstanceOf(PostgresAbandonNotices)
  })

  // The disk half of the lifecycle. `DocAgentService.sweep` ends RUNS and reaches a clone only
  // through the run that names one, so a run whose record is gone leaves its directory behind for
  // good: thirty-six of them had accumulated on the deployment over eight days. These cases drive
  // the module's own bootstrap against a REAL temp directory, because the finding was not that the
  // pass was wrong, it was that no pass ran at all.
  describe('the workspace reaper', () => {
    const CHAIN = '0f3a9c21-7d44-4f2e-9a1b-2c6e5d8f0011'
    let root = ''
    let module: DocAgentApiModule | null = null

    const release = jest.fn()
    const boot = async (values: Record<string, string>): Promise<void> => {
      module = new DocAgentApiModule(
        new GovernanceService(new AuditStore()),
        new InMemoryRunStore(),
        cfg(values),
        { release } as never,
      )
      await module.onApplicationBootstrap()
    }

    // A clone in miniature, aged to `days` throughout: the page and the git file too, because the
    // pass takes the newest mtime anywhere in the tree and not the top directory's own.
    const clone = async (days: number): Promise<string> => {
      const dir = join(root, CHAIN)
      await mkdir(join(dir, 'guidelines'), { recursive: true })
      await writeFile(join(dir, 'guidelines', 'node.md'), '# Node\n')
      const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
      for (const path of [join(dir, 'guidelines', 'node.md'), join(dir, 'guidelines'), dir]) {
        await utimes(path, when, when)
      }
      return dir
    }

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'wp405-module-reaper-'))
    })

    afterEach(async () => {
      module?.onApplicationShutdown()
      module = null
      await rm(root, { recursive: true, force: true })
    })

    it('reaps a clone nothing remembers on the startup pass', async () => {
      const stale = await clone(9)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(existsSync(stale)).toBe(false)
    })

    it('releases the write gate hold of every chain whose directory it deleted (L-O18)', async () => {
      release.mockClear()
      await clone(9)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(release).toHaveBeenCalledWith(CHAIN)
    })

    it('releases nothing for a clone it kept', async () => {
      release.mockClear()
      await clone(1)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(release).not.toHaveBeenCalled()
    })

    it('leaves a clone that was touched inside the configured age', async () => {
      const fresh = await clone(1)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(existsSync(fresh)).toBe(true)
    })

    // The root it walks is the write path's OWN variable, so the reaper and the workspaces cannot
    // be pointed at two different directories. With none configured there is nothing to walk, and
    // the pass must not invent a directory to walk instead.
    it('reaps nothing at all when no workspace root is configured', async () => {
      const stale = await clone(9)
      await boot({})
      expect(existsSync(stale)).toBe(true)
    })

    it('honours the configured age under its own name', async () => {
      const stale = await clone(9)
      // Ten days, so a nine day old clone stays. Without the variable reaching the pass this would
      // be the two day default and the directory would be gone.
      await boot({
        KB_WRITE_WORKSPACE_ROOT: root,
        KB_WRITE_WORKSPACE_MAX_AGE_MS: String(10 * 24 * 60 * 60 * 1000),
      })
      expect(existsSync(stale)).toBe(true)
    })

    // An age at or below the run TTL means a clone can be taken while its person is still being
    // given time to authorize the draft in it. It is warned about rather than clamped: the operator
    // set both numbers, and `workspaceMaxAgeMsOf`'s floor already stops the value that destroys
    // work outright.
    it('warns when the age is not above the run TTL, naming both variables', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      await boot({
        KB_WRITE_WORKSPACE_ROOT: root,
        KB_WRITE_WORKSPACE_MAX_AGE_MS: String(2 * 60 * 60 * 1000),
        DOC_AGENT_RUN_TTL_MS: String(24 * 60 * 60 * 1000),
      })
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/KB_WRITE_WORKSPACE_MAX_AGE_MS.*DOC_AGENT_RUN_TTL_MS/s),
      )
      jest.restoreAllMocks()
    })

    // The operator of the deployment had no way to find out that thirty clones existed. A pass that
    // reported only when it acted would leave the same blind spot one size smaller, so the line is
    // written on every pass, the empty ones included.
    it('reports every pass, including the one that removed nothing', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      await clone(1)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(log).toHaveBeenCalledWith(expect.stringContaining('removed 0, kept 1'))
      jest.restoreAllMocks()
    })

    it('names what it removed, so the line says which clones went', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      await clone(9)
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(log).toHaveBeenCalledWith(expect.stringContaining(CHAIN))
      jest.restoreAllMocks()
    })

    // The hourly pass after the startup one. `unref` keeps it from pinning the process in the event
    // loop, and shutdown clears it, or a test run would hold a timer per module it constructed.
    it('keeps an unreffed hourly timer that shutdown clears', async () => {
      const unref = jest.spyOn(global, 'setInterval')
      await boot({ KB_WRITE_WORKSPACE_ROOT: root })
      expect(unref).toHaveBeenCalledWith(expect.any(Function), 60 * 60 * 1000)
      const timer = unref.mock.results[0]?.value as NodeJS.Timeout
      expect(timer.hasRef()).toBe(false)
      module?.onApplicationShutdown()
      unref.mockRestore()
    })
  })
})
