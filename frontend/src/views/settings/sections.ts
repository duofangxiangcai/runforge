import type { SettingGroup, SettingView } from '@/integrations/contract'

// The page's sub-sections of a settings group, by what an Admin configures rather than by how the
// backend names its keys. A key matches the first rule whose pattern it fits; a key no rule knows
// (one added to the catalogue later) lands in `other`, so nothing the backend lists is ever hidden.
export type SectionId =
  | 'connection'
  | 'oauth'
  | 'workflow'
  | 'harness'
  | 'kb'
  | 'wiki'
  | 'review'
  | 'ladder'
  | 'kpi'
  | 'webhook'
  | 'jira'
  | 'internal'
  | 'investigator'
  | 'capabilities'
  | 'other'

const RULES: Record<SettingGroup, [SectionId, RegExp][]> = {
  gitlab: [
    ['oauth', /^GITLAB_OAUTH_/],
    ['kpi', /^GITLAB_KPI_/],
    ['connection', /^GITLAB_/],
    ['workflow', /^WORKFLOW_/],
    ['harness', /^HARNESS_/],
    ['wiki', /^KB_WIKI_|^KB_WRITE_GENERAL_WIKI$|^KB_PROJECT_WIKIS$/],
    ['kb', /^KB_GITLAB_/],
    ['review', /^MR_REVIEW_/],
    ['ladder', /^LADDER_/],
  ],
  erpnext: [
    ['oauth', /^ERPNEXT_OAUTH_/],
    ['connection', /^ERPNEXT_/],
    ['kb', /^KB_ERPNEXT_/],
    ['webhook', /^WORKFLOW_ERPNEXT_/],
  ],
  tickets: [
    ['jira', /^JIRA_/],
    ['internal', /^INTERNAL_TICKETS_/],
  ],
  agents: [
    ['investigator', /^ADVISOR_TICKET_INVESTIGATOR_/],
    ['capabilities', /^ADVISOR_CAP_/],
  ],
}

// The order the page shows a group's sections in (the rules above are in matching order).
const ORDER: Record<SettingGroup, SectionId[]> = {
  gitlab: ['connection', 'oauth', 'workflow', 'harness', 'kb', 'wiki', 'review', 'ladder', 'kpi'],
  erpnext: ['connection', 'oauth', 'kb', 'webhook'],
  tickets: ['jira', 'internal'],
  agents: ['investigator', 'capabilities'],
}

export interface Section {
  id: SectionId
  settings: SettingView[]
}

export function sectionOf(group: SettingGroup, key: string): SectionId {
  return RULES[group]?.find(([, pattern]) => pattern.test(key))?.[0] ?? 'other'
}

// The group's settings split into sections, in display order (`other` last), empty sections
// dropped. Within a section the backend's catalogue order is kept.
export function sectionsOf(group: SettingGroup, settings: SettingView[]): Section[] {
  return [...(ORDER[group] ?? []), 'other' as const]
    .map((id) => ({ id, settings: settings.filter((s) => sectionOf(group, s.key) === id) }))
    .filter((s) => s.settings.length > 0)
}
