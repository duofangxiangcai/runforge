import { isObj } from '../../lib/plugin'

// The toolchain profile (pkt.toolchain-profile@1): what triage decided a repository needs. Copied from
// the old workflow/toolchain/triage-outcome.ts and reshaped for PKT §2: the flow always authors an image
// (extend | new), so the old reuse / commands outcomes are gone; every command carries its evidence.
// Pure: no ports, no storage.

/** The eight runtime commands every profile carries (old harness/runtime/runtime-profile.ts). */
export const RUNTIME_COMMAND_NAMES = [
  'install',
  'build',
  'test',
  'lint',
  'typecheck',
  'format',
  'coverage',
  'mutation',
] as const
export type RuntimeCommandName = (typeof RUNTIME_COMMAND_NAMES)[number]

export interface ImageFeature {
  name: string
  env?: Record<string, string>
}

export interface ToolchainProfile {
  outcome: 'extend' | 'new'
  reason: string
  commands: Partial<Record<RuntimeCommandName, string>>
  // Per command: repository paths that justify it, or `none: <why>` when the repository has no tool.
  evidence: Partial<Record<RuntimeCommandName, string[]>>
  image: { name: string; features: ImageFeature[] }
  newFeatures: string[]
}

export type Parse<T> = { ok: true; value: T } | { ok: false; reason: string }

/** The file the triage agent writes under `.harness/out/`. */
export const PROFILE_FILE = 'toolchain/profile.json'

// Image and feature names become paths in the toolchain repository, so one safe path segment.
export const NAME = /^[a-z0-9][a-z0-9._-]*$/
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/
const KINDS = ['extend', 'new'] as const
const KEYS = ['outcome', 'reason', 'commands', 'evidence', 'image', 'newFeatures']

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const stray = (o: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(o).find((k) => !allowed.includes(k))

/**
 * Structural parse of the agent's profile. Refuses what no later station could act on (wrong shape,
 * unknown keys); leaves completeness (all eight commands, evidence, fail-closed) to
 * pkt/check/runtime-commands, so a missing command is a red with fault `profile`, not an unparsable.
 */
export function parseProfile(raw: string): Parse<ToolchainProfile> {
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch (e) {
    return { ok: false, reason: `${PROFILE_FILE} is not JSON: ${(e as Error).message}` }
  }
  if (!isObj(doc)) return { ok: false, reason: `${PROFILE_FILE} is not a JSON object` }
  const s = stray(doc, KEYS)
  if (s !== undefined)
    return { ok: false, reason: `the profile carries no "${s}" (allowed: ${KEYS.join(', ')})` }
  if (!KINDS.includes(doc.outcome as never))
    return { ok: false, reason: `"outcome" must be one of ${KINDS.join(', ')}` }
  if (!isText(doc.reason)) return { ok: false, reason: '"reason" must be a non-empty string' }

  const commands: ToolchainProfile['commands'] = {}
  if (doc.commands !== undefined) {
    if (!isObj(doc.commands)) return { ok: false, reason: '"commands" must be an object' }
    for (const [k, v] of Object.entries(doc.commands)) {
      if (!(RUNTIME_COMMAND_NAMES as readonly string[]).includes(k))
        return {
          ok: false,
          reason: `"commands.${k}" is not one of ${RUNTIME_COMMAND_NAMES.join(', ')}`,
        }
      if (typeof v !== 'string') return { ok: false, reason: `"commands.${k}" must be a string` }
      commands[k as RuntimeCommandName] = v
    }
  }
  const evidence: ToolchainProfile['evidence'] = {}
  if (doc.evidence !== undefined) {
    if (!isObj(doc.evidence)) return { ok: false, reason: '"evidence" must be an object' }
    for (const [k, v] of Object.entries(doc.evidence)) {
      if (!(RUNTIME_COMMAND_NAMES as readonly string[]).includes(k))
        return { ok: false, reason: `"evidence.${k}" is not a runtime command` }
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string'))
        return { ok: false, reason: `"evidence.${k}" must be a list of strings` }
      evidence[k as RuntimeCommandName] = v as string[]
    }
  }
  const image = parseImage(doc.image)
  if ('reason' in image) return { ok: false, reason: image.reason }
  const declared = new Set(image.features.map((f) => f.name))
  const newFeatures = doc.newFeatures ?? []
  if (
    !Array.isArray(newFeatures) ||
    !newFeatures.every((f) => typeof f === 'string' && declared.has(f))
  ) {
    return { ok: false, reason: '"newFeatures" must list names from "image.features"' }
  }
  return {
    ok: true,
    value: {
      outcome: doc.outcome as ToolchainProfile['outcome'],
      reason: doc.reason,
      commands,
      evidence,
      image,
      newFeatures: newFeatures as string[],
    },
  }
}

function parseImage(raw: unknown): ToolchainProfile['image'] | { reason: string } {
  if (!isObj(raw)) return { reason: '"image" is required' }
  const s = stray(raw, ['name', 'features'])
  if (s !== undefined) return { reason: `"image" carries no "${s}"` }
  if (typeof raw.name !== 'string' || !NAME.test(raw.name))
    return { reason: '"image.name" must be a lower-case name (a-z, 0-9, ".", "_", "-")' }
  if (!Array.isArray(raw.features) || raw.features.length === 0)
    return { reason: '"image.features" must be a non-empty list' }
  const features: ImageFeature[] = []
  for (const f of raw.features as unknown[]) {
    if (!isObj(f) || typeof f.name !== 'string' || !NAME.test(f.name))
      return { reason: 'every "image.features" entry needs a lower-case "name"' }
    const fs = stray(f, ['name', 'env'])
    if (fs !== undefined) return { reason: `feature "${f.name}" carries no "${fs}"` }
    if (f.env === undefined) {
      features.push({ name: f.name })
      continue
    }
    if (
      !isObj(f.env) ||
      !Object.entries(f.env).every(([k, v]) => ENV_KEY.test(k) && typeof v === 'string')
    ) {
      return { reason: `feature "${f.name}": "env" maps UPPER_CASE names to strings` }
    }
    features.push({ name: f.name, env: f.env as Record<string, string> })
  }
  return { name: raw.name, features }
}

// K-385: a command that always fails, or does nothing at all, is fail-closed. The old config station
// wrote `echo "no <key> command declared ..." >&2; exit 1` for a missing command; that text, a bare
// `false` / `exit <n≠0>`, or an empty / no-op-only command is what this catches. A command that
// says "no tool" and exits 0 is allowed (the triage guide asks for exactly that).
const ALWAYS_FAILS = [
  /(^|[;&|]\s*)exit\s+[1-9]\d*\s*$/,
  /^\s*(\/bin\/)?false\s*$/,
  /no \w+ command declared for this runtime profile/,
]
const NO_OP = /^\s*(:|true|\/bin\/true|exit\s+0)?\s*$/

export function isFailClosed(command: string | undefined): boolean {
  if (command === undefined) return true
  return NO_OP.test(command) || ALWAYS_FAILS.some((re) => re.test(command.trim()))
}

/** The commands of a profile that are missing or fail-closed (TI-4: such a profile is never written). */
export function failClosedCommands(commands: ToolchainProfile['commands']): RuntimeCommandName[] {
  return RUNTIME_COMMAND_NAMES.filter((k) => isFailClosed(commands[k]))
}
