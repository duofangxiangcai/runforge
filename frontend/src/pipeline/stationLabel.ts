import type { StationView } from '@/workflow/contract'
import { STATION_NAME_KEYS } from '@/workflow/route-display'

// The name a person reads for a station. Descriptors carry no display name, so the pages used to print
// the station id (`human_review`). The ids the shipped lines use have a name in the `stations`
// catalogue (route display data, `route-display.ts`); a station an admin added under an id of their
// own is shown as that id rather than as a missing key.
export function stationLabel(t: (key: string) => string, station: string): string {
  return Object.hasOwn(STATION_NAME_KEYS, station) ? t(STATION_NAME_KEYS[station]) : station
}

/** The Font Awesome 5 icon of a station kind; null kind (a station off the descriptor) has none. */
export function stationKindIcon(kind: StationView['kind'] | null): string | null {
  switch (kind) {
    case 'human-gate':
      return 'user'
    case 'agent-run':
      return 'robot'
    case 'automatic-check':
      return 'clipboard-check'
    case 'approval':
      return 'user-check'
    default:
      return null
  }
}

/** The catalogue key of a station kind's short name ("Person", "Agent", "Check", "Approval"). */
export function stationKindKey(kind: StationView['kind'] | null): string {
  return kind === null ? 'stations.kind.unknown' : `stations.kind.${kind}`
}
