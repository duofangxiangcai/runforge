// PKT plugin registration (PKT §2): the toolchain flow's plugins, registered with PH once. The flow
// also uses five PKD plugins (artifact, ci-cause + ci-conclusive, mr-state, ci-verdict, notify); PKD
// registers those.
import { registerPlugin } from '../../visit/ph/catalogue'
import type { AnyPlugin } from '../../visit/ph/sdk'
import { PKT_JUDGING } from './checks'
import { PKT_EFFECTORS } from './effectors'
import { PKT_SOURCES } from './sources'

const PLUGINS: AnyPlugin[] = [...PKT_SOURCES, ...PKT_JUDGING, ...PKT_EFFECTORS]

let registered: string[] | null = null

/** Registers every PKT plugin with PH once; returns the registered ids. Idempotent. */
export function registerPktPlugins(): string[] {
  if (registered) return registered
  registered = PLUGINS.map((p) => registerPlugin(p).manifest.id)
  return registered
}

export const pktPlugins = (): AnyPlugin[] => PLUGINS
