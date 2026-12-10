import { Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { KbModule, KB_STORE } from '../core/kb/kb.module'
import { KbVisibilityService } from '../core/kb/kb-visibility.service'
import type { KbStore } from '../core/kb/kb-store'
import {
  DEFAULT_LAYER_RULES,
  GENERAL_WIKI,
  parseLayerRules,
  type LayerRule,
} from '../core/kb/write/layer'
import { parseGuidelineRoutes, type GuidelineRoute } from './guideline-routing'
import { IntentService } from './intent.service'
import { SessionController } from './session.controller'
import { SessionKnowledgeCache } from './session-knowledge-cache'
import { SessionResolutionService } from './session-resolution.service'
import { SessionTelemetry } from './session-telemetry'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { reloadable } from '../core/settings/reloadable'

// The session seam of `WP-39.7`: what a developer session knows before it acts.
//
// It reads through `core/kb` and adds nothing there. `KB_STORE` is exported by that module, and the
// layer rules come from the one table that says where a memory page and a guideline page live, so a
// deployment that moved either is followed rather than second-guessed.

// Both tables are parsed once FOR THIS MODULE and handed to every consumer in it from here, for the
// reason `kb.module.ts` gives about its own: two reads are two answers, and the one that decides
// which guidelines a session is served would then depend on which consumer was asked.
//
// Once for this module and not once for the application: `kb.module.ts` parses `KB_WRITE_LAYER_RULES`
// for the write path too. Harmless, because the parse is deterministic and neither module mutates
// the result — but the claim is scoped here rather than left to read wider than it is.
export const SESSION_GUIDELINE_ROUTES = Symbol('SESSION_GUIDELINE_ROUTES')
export const SESSION_LAYER_RULES = Symbol('SESSION_LAYER_RULES')

@Module({
  imports: [KbModule],
  controllers: [SessionController],
  providers: [
    SessionTelemetry,
    {
      provide: SESSION_GUIDELINE_ROUTES,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        parseGuidelineRoutes(config.get<string>('SESSION_GUIDELINE_ROUTES')),
    },
    {
      provide: SESSION_LAYER_RULES,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        parseLayerRules(config.get<string>('KB_WRITE_LAYER_RULES')) ?? DEFAULT_LAYER_RULES,
    },
    {
      // How this deployment addresses the general wiki, read from the SAME catalogued setting the
      // write path reads (`KB_WRITE_GENERAL_WIKI`, `kb-write.module.ts`'s `generalWikiOf`), blank
      // counting as absent, because the two have to agree. Reloadable on it, so a page save takes
      // effect without a restart; the rebuild also drops the resolutions remembered under the old
      // wiki. Not listed on the settings page: it is a consumer, not an integration of its own.
      provide: SessionResolutionService,
      inject: [KB_STORE, KbVisibilityService, SESSION_LAYER_RULES, IntegrationSettings],
      useFactory: (
        store: KbStore,
        visibility: KbVisibilityService,
        rules: readonly LayerRule[],
        settings: IntegrationSettings,
      ): SessionResolutionService => {
        const of = (wiki: string) => new SessionResolutionService(store, visibility, rules, wiki)
        return reloadable<SessionResolutionService>({
          settings,
          keys: ['KB_WRITE_GENERAL_WIKI'],
          label: 'Session general wiki',
          listed: false,
          build: (env) => ({
            instance: of(env.KB_WRITE_GENERAL_WIKI ?? GENERAL_WIKI),
            variant: 'real',
          }),
          fallback: (reason) => ({ instance: of(GENERAL_WIKI), variant: 'real', reason }),
        })
      },
    },
    {
      provide: SessionKnowledgeCache,
      inject: [SessionResolutionService, IntentService, SessionTelemetry],
      useFactory: (
        resolution: SessionResolutionService,
        intent: IntentService,
        telemetry: SessionTelemetry,
      ) => new SessionKnowledgeCache(resolution, intent, telemetry),
    },
    {
      provide: IntentService,
      inject: [KB_STORE, KbVisibilityService, SESSION_GUIDELINE_ROUTES, SESSION_LAYER_RULES],
      useFactory: (
        store: KbStore,
        visibility: KbVisibilityService,
        routes: readonly GuidelineRoute[],
        rules: readonly LayerRule[],
      ) => new IntentService(store, visibility, routes, rules),
    },
  ],
  exports: [SessionResolutionService, IntentService, SessionTelemetry, SessionKnowledgeCache],
})
export class SessionModule {}
