/**
 * i18n catalog + helpers.
 *
 * Each view contributes one module under `locales/` exporting `{ en, de, zh }`,
 * where every locale is a namespaced tree (`{ <namespace>: { ... } }`). Modules
 * use distinct top-level namespaces, so merging them per locale never collides.
 *
 * `main.ts` passes all merged locales to vue-i18n at startup: `initialMessages`
 * preloads every locale so switching language never flashes missing keys.
 */
import type { Locale, LocaleModule, Messages } from './types'

import common from './locales/common'
import shell from './locales/shell'
import login from './locales/login'
import knowledge from './locales/knowledge'
import aiProviders from './locales/aiProviders'
import harness from './locales/harness'
import tickets from './locales/tickets'
import mr from './locales/mr'
import aiOps from './locales/aiOps'
import activity from './locales/activity'
import logs from './locales/logs'
import workflow from './locales/workflow'
import manualTasks from './locales/manualTasks'
import notification from './locales/notification'
import terminal from './locales/terminal'
import users from './locales/users'
import projects from './locales/projects'
import dependencyScan from './locales/dependencyScan'
import settings from './locales/settings'
import diagnostics from './locales/diagnostics'
import integrations from './locales/integrations'
import stations from './locales/stations'
import runPage from './locales/runPage'
import pipelineTickets from './locales/pipelineTickets'
import advisors from './locales/advisors'
import envInvestigator from './locales/envInvestigator'
import toolchain from './locales/toolchain'
import runViews from './locales/runViews'
import genericPages from './locales/genericPages'
import runActions from './locales/runActions'

export type { Locale } from './types'

export const supportedLocales: Locale[] = ['en', 'de', 'zh']

export const defaultLocale: Locale = 'en'

/** Options for the top-right language switcher (label shown in its native form). */
export const languageOptions: { value: Locale; label: string }[] = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
  { value: 'zh', label: '中文' },
]

const modules: LocaleModule[] = [
  common,
  shell,
  login,
  knowledge,
  aiProviders,
  harness,
  tickets,
  mr,
  aiOps,
  activity,
  logs,
  workflow,
  stations,
  runPage,
  pipelineTickets,
  advisors,
  envInvestigator,
  toolchain,
  runViews,
  genericPages,
  runActions,
  manualTasks,
  notification,
  terminal,
  users,
  projects,
  dependencyScan,
  settings,
  integrations,
  diagnostics,
]

function merge(locale: Locale): Messages {
  return Object.assign({}, ...modules.map((m) => m[locale]))
}

export const messages: Record<Locale, Messages> = {
  en: merge('en'),
  de: merge('de'),
  zh: merge('zh'),
}
