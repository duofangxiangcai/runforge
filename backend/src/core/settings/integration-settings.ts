import { httpOrigin } from '../secrets/http-origin'
import {
  CATALOGUE,
  SETTING_KEYS,
  isSettingKey,
  type SettingKey,
} from './integration-settings.catalogue'

export interface SettingRow {
  key: SettingKey
  value: string
  updatedAt: string
  updatedBy: string
  /** Bound secrets only: the origins the value was saved (or last confirmed) for, `joinOrigins`. */
  boundOrigin?: string
}

export type UnrestoredReason = 'key-missing' | 'undecryptable'

export type SettingSource = 'page' | 'environment' | 'unset' | 'unrestored'

// A binding is the set of origins a secret was issued (or confirmed) for, stored as one string,
// space-separated and sorted (an origin never contains a space).
const byCodeUnit = (a: string, b: string): number => Number(a > b) - Number(a < b)
export const joinOrigins = (origins: readonly string[]): string =>
  [...new Set(origins)].sort(byCodeUnit).join(' ')
const splitOrigins = (stored: string): string[] => stored.split(' ').filter(Boolean)

// A pending change of one key, applied to a lookup.
export interface SettingChange {
  key: SettingKey
  value: string | undefined
}

const effective = (v: string | undefined): string | undefined => v?.trim() || undefined

// The effective integration settings: a stored row wins (an empty row means "explicitly unset"),
// otherwise the process environment is used. A secret row that could not be opened is "unrestored"
// and fails closed: it answers undefined, as an explicit unset, and never falls back to the
// environment. Synchronous and in memory; the store keeps it current through apply/remove/
// markUnrestored/bind.
export class IntegrationSettings {
  private readonly rows = new Map<SettingKey, SettingRow>()
  private readonly unrestored = new Map<SettingKey, UnrestoredReason>()
  // Bound origins of environment secrets, recorded when an Admin confirmed a base URL change.
  private readonly bindings = new Map<SettingKey, string>()
  private readonly listeners = new Set<(keys: SettingKey[]) => void>()
  private overlay: NodeJS.ProcessEnv | undefined
  // Every secret value seen since boot (env and page rows, empty skipped). Never logged or returned
  // except through `effectiveSecrets`, which only the redactors call.
  readonly #seenSecrets = new Set<string>()
  version = 0

  constructor(
    rows: SettingRow[],
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
  ) {
    for (const key of SETTING_KEYS) this.see(key, baseEnv[key])
    for (const r of rows) {
      this.rows.set(r.key, r)
      this.see(r.key, r.value)
    }
  }

  // A detached copy over the same environment holding exactly what the database holds (a write
  // decides its bindings on it). Notifies no listener of this instance.
  detached(stored: {
    rows: SettingRow[]
    unrestored: { key: SettingKey; reason: UnrestoredReason }[]
    bindings: { key: SettingKey; origin: string }[]
  }): IntegrationSettings {
    const copy = new IntegrationSettings(stored.rows, this.baseEnv)
    for (const u of stored.unrestored) copy.markUnrestored(u.key, u.reason)
    for (const b of stored.bindings) copy.bind(b.key, b.origin)
    return copy
  }

  // Redaction set: see `effectiveSecrets`.
  seenSecrets(): string[] {
    return [...this.#seenSecrets]
  }

  private see(key: SettingKey, value: string | undefined): void {
    const v = value?.trim()
    if (v && CATALOGUE[key].secret) this.#seenSecrets.add(v)
  }

  get(key: SettingKey): string | undefined {
    if (this.unrestored.has(key)) return undefined
    const row = this.rows.get(key)
    return effective(row ? row.value : this.baseEnv[key])
  }

  // The environment's value of a key, whatever the page holds.
  envValue(key: SettingKey): string | undefined {
    return effective(this.baseEnv[key])
  }

  source(key: SettingKey): SettingSource {
    if (this.unrestored.has(key)) return 'unrestored'
    if (this.rows.has(key)) return 'page'
    return this.get(key) === undefined ? 'unset' : 'environment'
  }

  unrestoredReason(key: SettingKey): UnrestoredReason | undefined {
    return this.unrestored.get(key)
  }

  meta(key: SettingKey): { updatedAt: string; updatedBy: string } | undefined {
    const row = this.rows.get(key)
    return row && { updatedAt: row.updatedAt, updatedBy: row.updatedBy }
  }

  // The origins a secret is sent to now (sorted, distinct), through its catalogue destinations;
  // `change` applies a pending write first. Empty: no destination is set, or the key is not sent.
  presentedTo(key: SettingKey, change?: SettingChange): string[] {
    return this.origins(key, (name) =>
      name === change?.key ? effective(change.value) : this.read(name),
    )
  }

  // A secret's own host: the URL of its first destination, and the key that names it (the first
  // of the destination when none is set). Undefined: the secret is not sent anywhere.
  ownHost(key: SettingKey): { name: string; url?: string } | undefined {
    const first = CATALOGUE[key].boundBy?.[0]
    if (!first) return undefined
    const name = first.find((n) => this.read(n) !== undefined)
    return name ? { name, url: this.read(name) } : { name: first[0] }
  }

  // A catalogued key's effective value, or an env-only key's environment value.
  private read(name: string): string | undefined {
    return isSettingKey(name) ? this.get(name) : effective(this.baseEnv[name])
  }

  // The origins a secret is bound to: recorded on its page row (a page row without one is not
  // bound yet) or by a confirmed change, otherwise the origins its environment value is sent to
  // under the environment alone. Undefined: not bound.
  boundTo(key: SettingKey): string[] | undefined {
    if (!CATALOGUE[key].boundBy) return undefined
    const row = this.rows.get(key)
    const recorded = row ? row.boundOrigin : this.bindings.get(key)
    if (recorded !== undefined) return splitOrigins(recorded)
    return row ? undefined : this.envBoundTo(key)
  }

  // The binding an environment secret has from the environment alone.
  envBoundTo(key: SettingKey): string[] | undefined {
    const origins = this.origins(key, (name) => effective(this.baseEnv[name]))
    return origins.length > 0 ? origins : undefined
  }

  // Configured secrets that are sent somewhere but bound to nothing (a page row stored before
  // bindings existed, or a token stored before any base URL): what to stamp them with.
  unbound(): { key: SettingKey; origin: string }[] {
    return SETTING_KEYS.flatMap((key) => {
      if (this.get(key) === undefined || this.boundTo(key) !== undefined) return []
      const origins = this.presentedTo(key)
      return origins.length > 0 ? [{ key, origin: joinOrigins(origins) }] : []
    })
  }

  private origins(key: SettingKey, read: (name: string) => string | undefined): string[] {
    const out = new Set<string>()
    for (const destination of CATALOGUE[key].boundBy ?? []) {
      const url = destination.map(read).find((v) => v !== undefined)
      const origin = httpOrigin(url)
      if (origin) out.add(origin)
    }
    return [...out].sort(byCodeUnit)
  }

  // The environment with every catalogued key replaced by its effective value; cached per version
  // and frozen, because every caller shares the one object.
  env(): NodeJS.ProcessEnv {
    if (!this.overlay) {
      const out = { ...this.baseEnv }
      for (const key of SETTING_KEYS) {
        const v = this.get(key)
        if (v === undefined) delete out[key]
        else out[key] = v
      }
      this.overlay = Object.freeze(out)
    }
    return this.overlay
  }

  // A no-op when the row is already held as is, so a reload of unchanged rows bumps no version.
  apply(row: SettingRow): void {
    const held = this.rows.get(row.key)
    if (
      held &&
      !this.unrestored.has(row.key) &&
      held.value === row.value &&
      held.updatedAt === row.updatedAt &&
      held.updatedBy === row.updatedBy &&
      held.boundOrigin === row.boundOrigin
    )
      return
    this.rows.set(row.key, row)
    this.unrestored.delete(row.key)
    this.bindings.delete(row.key)
    this.see(row.key, row.value)
    this.changed(row.key)
  }

  // Back to the environment value. A no-op (no version, no notification) when nothing was stored.
  remove(key: SettingKey): void {
    this.bindings.delete(key)
    const hadRow = this.rows.delete(key)
    const hadMark = this.unrestored.delete(key)
    if (hadRow || hadMark) this.changed(key)
  }

  // A stored secret that could not be opened: fails closed until it is saved again or reset.
  markUnrestored(key: SettingKey, reason: UnrestoredReason): void {
    if (this.unrestored.get(key) === reason) return
    this.rows.delete(key)
    this.bindings.delete(key)
    this.unrestored.set(key, reason)
    this.changed(key)
  }

  // Records the origins (`joinOrigins`) a secret is bound to. Not a change of any effective value, so no version.
  bind(key: SettingKey, origin: string): void {
    const row = this.rows.get(key)
    if (row) this.rows.set(key, { ...row, boundOrigin: origin })
    else this.bindings.set(key, origin)
  }

  onChange(listener: (keys: SettingKey[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(key: SettingKey): void {
    this.version++
    this.overlay = undefined
    for (const l of this.listeners) l([key])
  }
}

// Every catalogued secret value seen since boot, empty ones skipped: the env value of each secret
// key and every page row ever applied. The harness and the run history redact these at use time in
// addition to HARNESS_SECRETS, so a token set on the settings page is redacted like one from the
// environment, and a token rotated away (or an env value a row overrides) stays redacted, because
// running Pods and in-flight calls may still print it.
export function effectiveSecrets(settings: IntegrationSettings): string[] {
  return settings.seenSecrets()
}
