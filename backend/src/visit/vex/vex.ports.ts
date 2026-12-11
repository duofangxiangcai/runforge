import type { MoveRequest, MoveResult } from '../../engine/eng/eng.types'
import type { GateRunner } from '../jdg/gate-runner'
import type { CapConfig } from '../../runtime/cap/cap.config'

// The two collaborators VEX reaches through a token because their owners publish a class, not a token:
// ENG's `reconcile` (the Hold port, D-08 move requests) and JDG's gate chain. VexModule binds them with
// `useExisting` to the owners' providers (see vex.module.ts).
export const VEX_ENGINE = Symbol('VEX_ENGINE')
export interface VexEngine {
  reconcile(req: MoveRequest): Promise<MoveResult>
}

export const VEX_GATES = Symbol('VEX_GATES')
export type VexGates = Pick<
  GateRunner,
  'runChain' | 'validateChain' | 'disclosures' | 'reusableGates' | 'clearOverrides'
>

export interface VexConfig {
  heartbeatS: number
  leaseTtlS: number
  noProgressS: number
  abandonWindowS: number
  routeBusyMax: number
  inputBackoffS: number[]
  driverTickS: number
  dispatchTickS: number
  judgeAgent: string
  confirmAgent: string
  instance: string
  backendBaseUrl: string // CAP config (CAP_BACKEND_BASE_URL), the one source
  bundleRef: string // CAP config (RUNNER_BUNDLE_REF), the one source
  manualEnvAllow: string[]
  manualWindowS: number
  // The CLI family the runner image runs an Attempt with, for Agents whose row lists several (AGT cliOf).
  cliFamily: string
}

const num = (v: string | undefined, d: number): number =>
  v && Number.isFinite(Number(v)) ? Number(v) : d

export function vexConfig(
  env: NodeJS.ProcessEnv,
  instance: string,
  runner: Pick<CapConfig['runner'], 'backendBaseUrl' | 'bundleRef'>,
): VexConfig {
  return {
    heartbeatS: num(env.VEX_HEARTBEAT_S, 60),
    leaseTtlS: num(env.VEX_LEASE_TTL_S, 180),
    noProgressS: num(env.VEX_NO_PROGRESS_S, 1800),
    abandonWindowS: num(env.VEX_ABANDON_WINDOW_S, 3600),
    routeBusyMax: num(env.VEX_ROUTE_BUSY_MAX, 60),
    inputBackoffS: (env.VEX_INPUT_BACKOFF_S ?? '30,120,480')
      .split(',')
      .map((x) => num(x.trim(), 30)),
    driverTickS: num(env.VEX_DRIVER_TICK_S, 15),
    dispatchTickS: num(env.VEX_DISPATCH_TICK_S, 5),
    judgeAgent: env.VEX_JUDGE_AGENT ?? 'agent:product-owner',
    confirmAgent: env.VEX_CONFIRM_AGENT ?? 'agent:ui-ux',
    instance,
    backendBaseUrl: runner.backendBaseUrl,
    bundleRef: runner.bundleRef,
    manualEnvAllow: (env.VEX_MANUAL_ENV_ALLOW ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    manualWindowS: num(env.VEX_MANUAL_WINDOW_S, 8 * 3600),
    cliFamily: env.VEX_CLI_FAMILY?.trim() || 'claude-code', // the runner image carries claude-code and opencode
  }
}
