// Route display data (decoupling step 4, decision 10): labels, colours and icons keyed by a station
// id or by a status that shares the ids' spellings. Data only, never behaviour: every export is a
// `const` object literal of strings (`scripts/ratchets/roles-boundary.js`, rule 5), and whether a
// station parks or ends a run is its served role's (`roleOf.ts`), never this file's.

/**
 * The catalogue key of the name of each station id the shipped lines use (`stationLabel.ts`).
 * Descriptors carry no display name; an id an admin added of their own is shown as that id.
 */
export const STATION_NAME_KEYS: Record<string, string> = {
  intake: 'stations.name.intake',
  spec: 'stations.name.spec',
  planning: 'stations.name.planning',
  implementing: 'stations.name.implementing',
  qa: 'stations.name.qa',
  human_review: 'stations.name.human_review',
  release: 'stations.name.release',
  release_gate: 'stations.name.release_gate',
  documentation: 'stations.name.documentation',
  answering: 'stations.name.answering',
  done: 'stations.name.done',
  cancelled: 'stations.name.cancelled',
  blocked: 'stations.name.blocked',
  suspended: 'stations.name.suspended',
}

/**
 * The option label of each stored station key the ai-ops candidates and eval-gate cards and the eval
 * grading page offer (the backend's `storedKey` tokens, in `OWNABLE_STATIONS` order). Each is shown
 * as the key itself; the key, not the label, is what the pages send.
 */
export const OWNABLE_STATION_LABELS: Record<string, string> = {
  spec: 'spec',
  planning: 'planning',
  implementing: 'implementing',
  qa: 'qa',
  human_review: 'human_review',
  release: 'release',
}
