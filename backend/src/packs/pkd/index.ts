// PKD plugin registration (PKD §2.1). Each station module exports its plugins; this is the one place
// they are registered with PH. Later stations append their arrays to STATIONS. A plugin id is
// registered once: a station reuses a plugin an earlier station already lists (S0 lists the shared
// Sources artifact / reentry / previous-deliverable / kb, the ledger-write Effector and the
// by-fault Locator; S1 impact-grading / repo-set; S2 diff / path-policy / ci-file-content /
// integration).
import { registerPlugin } from '../../visit/ph/catalogue'
import type { AnyPlugin } from '../../visit/ph/sdk'
import { S0_PLUGINS } from './s0'
import { S1_PLUGINS } from './s1'
import { S2_PLUGINS } from './s2'
import { S3_PLUGINS } from './s3'
import { S4_PLUGINS } from './s4'
import { S5_PLUGINS } from './s5'
import { S6_PLUGINS } from './s6'

const STATIONS: AnyPlugin[][] = [
  S0_PLUGINS,
  S1_PLUGINS,
  S2_PLUGINS,
  S3_PLUGINS,
  S4_PLUGINS,
  S5_PLUGINS,
  S6_PLUGINS,
]

let registered: string[] | null = null

/** Registers every PKD plugin with PH once; returns the registered ids. Idempotent. */
export function registerPkdPlugins(): string[] {
  if (registered) return registered
  registered = STATIONS.flat().map((p) => registerPlugin(p).manifest.id)
  return registered
}

export const pkdPlugins = (): AnyPlugin[] => STATIONS.flat()
