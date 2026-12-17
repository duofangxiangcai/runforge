// Route display data (decoupling step 4, decision 10): labels, colours and icons keyed by a station
// id or by a status that shares the ids' spellings. Data only, never behaviour: every export is a
// `const` object literal of strings (`scripts/ratchets/roles-boundary.js`, rule 5), and whether a
// station parks or ends a run is its served role's (`roleOf.ts`), never this file's.

/**
 * The catalogue key of the name of each station id the lines use (`stationDisplay.ts`). Descriptors
 * carry no display name; an id an admin added of their own is shown as that id.
 */
export const STATION_NAME_KEYS: Record<string, string> = {
  // The shipped lines' stations.
  spec: 'stations.name.spec',
  plan: 'stations.name.plan',
  'plan-lead': 'stations.name.plan-lead',
  implement: 'stations.name.implement',
  qa: 'stations.name.qa',
  review: 'stations.name.review',
  'release-gate': 'stations.name.release-gate',
  release: 'stations.name.release',
  docs: 'stations.name.docs',
  done: 'stations.name.done',
  aborted: 'stations.name.aborted',
  triage: 'stations.name.triage',
  author: 'stations.name.author',
  config: 'stations.name.config',
  // Ids older lines used: a run pinned to an older version can still stand on one.
  intake: 'stations.name.intake',
  planning: 'stations.name.planning',
  implementing: 'stations.name.implementing',
  human_review: 'stations.name.human_review',
  release_gate: 'stations.name.release_gate',
  documentation: 'stations.name.documentation',
  answering: 'stations.name.answering',
  blocked: 'stations.name.blocked',
  suspended: 'stations.name.suspended',
  cancelled: 'stations.name.cancelled',
}
