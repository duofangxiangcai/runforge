import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { Logger } from '@nestjs/common'
import type { IntegrationSettings } from './integration-settings'
import { maskUserinfo, type SettingKey } from './integration-settings.catalogue'

export type Variant = 'real' | 'mock' | 'unavailable'
export interface Built<T> {
  instance: T
  variant: Variant
  reason?: string
}
export interface ReloadableState {
  label: string
  variant: Variant
  reason?: string
  keys: SettingKey[]
}

interface Entry {
  state: () => ReloadableState
  instance: () => object
}

// Per proxy (state, pinning) and per settings instance (the admin page's list), both weak: two Nest
// apps in one process (specs) each see only their own features, and a closed app's rows go with it.
const entries = new WeakMap<object, Entry>()
const listed = new WeakMap<IntegrationSettings, Entry[]>()
// Every reloadable of the process, `listed: false` included, held weakly (a proxy's entry lives as
// long as the proxy does), so a unit of work can pin all of them at its start.
const all = new Set<WeakRef<Entry>>()

/** What a call on an `unavailableInstance` throws: names the feature and why, never a value. */
export class FeatureUnavailableError extends Error {
  constructor(
    readonly label: string,
    readonly reason: string,
  ) {
    super(`${label} is unavailable: ${reason}`)
    this.name = 'FeatureUnavailableError'
  }
}

// Names a framework probes on any provider and must not find: Nest's lifecycle hooks (it calls
// every one that is a function, at boot and shutdown) and `toJSON` (JSON.stringify calls it).
const PROBED = new Set([
  'then',
  'toJSON',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
])

// The instance an `unavailable` variant holds when there is no real stand-in: every method throws
// `FeatureUnavailableError`, so a consumer that skipped `isLive` fails with the reason instead of
// `x is not a function`. Not a thenable, and it has no lifecycle hooks for Nest to call.
export function unavailableInstance<T extends object>(label: string, reason: string): T {
  return new Proxy({} as T, {
    get: (_t, prop) =>
      typeof prop === 'symbol' || PROBED.has(prop)
        ? undefined
        : () => {
            throw new FeatureUnavailableError(label, reason)
          },
  })
}

// The instance a reloadable holds right now (the value itself for anything else). A unit of work
// that spans awaits pins once at its start, so a settings save in between cannot send the rest of it
// to the other variant (spec §3: in-flight work finishes on the instance it started on).
export function pinned<T extends object>(value: T): T {
  return (entries.get(value)?.instance() as T | undefined) ?? value
}

// What one unit of work (`withPinnedReloadables`) holds: per reloadable, the build it first saw.
// `open` ends with the unit, so a timer or callback it left behind (which inherits the async
// context) reads live instances again instead of keeping the old configuration forever.
interface PinScope {
  pins: Map<object, Built<object>>
  open: boolean
}
const scopes = new AsyncLocalStorage<PinScope>()

/**
 * Runs `work` on the configuration in effect when it starts (spec §3: in-flight work keeps the old
 * configuration). Every reloadable of the process is pinned at the start, so one `work` first
 * reaches after a settings save (through a collaborator, or a write it makes later) still answers
 * the start configuration. A pin is a version compare for a reloadable already built on the current
 * settings; one never built is built here. Each call opens a fresh scope, so a unit started from
 * inside another (a follow-up queued by a timer of the previous pass) reads the configuration in
 * effect when it starts.
 */
export async function withPinnedReloadables<R>(work: () => Promise<R>): Promise<R> {
  const scope: PinScope = { pins: new Map(), open: true }
  return scopes.run(scope, async () => {
    try {
      for (const ref of all) {
        const entry = ref.deref()
        if (entry) entry.instance()
        else all.delete(ref)
      }
      return await work()
    } finally {
      scope.open = false
    }
  })
}

// A provider whose instance is rebuilt lazily, on the first access after one of `keys` changed its
// effective value. Calls already running keep the old instance (functions are bound to it); an
// operation spanning several calls pins it with `pinned`. A rebuild of a mock starts it empty: its
// in-process state (seeded data, recorded calls) is not carried over.
// `listed: false` keeps the feature off the admin page's list (`reloadableStates`) while `isLive`,
// `pinned` and `reloadableState` still see it: for a provider derived from another listed one.
export function reloadable<T extends object>(opts: {
  settings: IntegrationSettings
  keys: readonly SettingKey[]
  label: string
  build: (env: NodeJS.ProcessEnv) => Built<T>
  fallback: (reason: string) => Built<T>
  listed?: boolean
}): T {
  const { settings, keys, label } = opts
  const log = new Logger(label)
  // `version`: the settings version the fingerprint was last checked at. Every property access
  // resolves, so an unchanged version reuses `current` without hashing; a moved version recomputes
  // the fingerprint, and only a change of one of `keys` rebuilds.
  let current: { built: Built<T>; fingerprint: string; version: number } | undefined

  // Hashed so a secret value is never held outside this comparison.
  const fingerprint = () =>
    createHash('sha256')
      .update(JSON.stringify(keys.map((k) => settings.get(k))))
      .digest('hex')

  // A build message is logged and shown on the page: ruling R5 says it names keys only, and this
  // is the backstop for one that does not (URL userinfo masked, every secret seen since boot cut).
  const redact = (message: string): string =>
    settings.seenSecrets().reduce((m, s) => m.split(s).join('***'), maskUserinfo(message))

  const resolve = (): Built<T> => {
    const version = settings.version
    if (current?.version === version) return current.built
    const fp = fingerprint()
    if (current?.fingerprint === fp) {
      current.version = version
      return current.built
    }
    let built: Built<T>
    try {
      built = opts.build(settings.env())
      if (built.reason !== undefined) built = { ...built, reason: redact(built.reason) }
      if (built.variant === 'mock') log.warn('using the mock implementation')
      else if (built.variant === 'real') log.log('using the real implementation')
      else log.warn(`unavailable: ${built.reason ?? 'no reason given'}`)
    } catch (e) {
      const message = redact(e instanceof Error ? e.message : String(e))
      log.error(`build failed: ${message}`)
      built = opts.fallback(message)
    }
    current = { built, fingerprint: fp, version }
    return built
  }

  // Inside an open `withPinnedReloadables` scope: the build this reloadable first gave the scope.
  // A first build is resolved outside the scope, so a build that reads another reloadable's state
  // sees the live one and the cache above never holds a result computed from pins.
  const pinKey = {}
  const held = (): Built<T> => {
    const scope = scopes.getStore()
    if (!scope?.open) return resolve()
    const pin = scope.pins.get(pinKey) as Built<T> | undefined
    if (pin) return pin
    const built = scopes.exit(resolve)
    scope.pins.set(pinKey, built)
    return built
  }

  const proxy = new Proxy({} as T, {
    get(_t, prop) {
      const instance = held().instance
      const value: unknown = Reflect.get(instance, prop)
      if (prop === 'then' && value === undefined) return undefined
      return typeof value === 'function' ? value.bind(instance) : value
    },
    has: (_t, prop) => Reflect.has(held().instance, prop),
    // So spreading or JSON-encoding the port sees the instance's own properties, not `{}`. The
    // target has none, so every descriptor must be configurable (a Proxy invariant).
    ownKeys: () => Reflect.ownKeys(held().instance),
    getOwnPropertyDescriptor: (_t, prop) => {
      const d = Reflect.getOwnPropertyDescriptor(held().instance, prop)
      return d && { ...d, configurable: true }
    },
    // So `instanceof` answers for the instance currently held.
    getPrototypeOf: () => Reflect.getPrototypeOf(held().instance),
  })
  const entry: Entry = {
    state: () => {
      const { variant, reason } = held()
      return { label, variant, ...(reason === undefined ? {} : { reason }), keys: [...keys] }
    },
    instance: () => held().instance,
  }
  entries.set(proxy, entry)
  all.add(new WeakRef(entry))
  if (opts.listed !== false) listed.set(settings, [...(listed.get(settings) ?? []), entry])
  return proxy
}

export function reloadableState(proxy: object): ReloadableState | undefined {
  return entries.get(proxy)?.state()
}

// The listed features built over `settings`, in registration order.
export function reloadableStates(settings: IntegrationSettings): ReloadableState[] {
  return (listed.get(settings) ?? []).map((e) => e.state())
}

// For a consumer that used to receive `null` when the feature was off: a bound value is live unless
// it is null, or a reloadable that currently holds a mock or unavailable variant. A plain object
// (a spec's stand-in, a provider that is not reloadable) is live, as it was before.
export function isLive<T extends object>(value: T | null | undefined): value is T {
  return value != null && (reloadableState(value)?.variant ?? 'real') === 'real'
}

// `isLive` and `pinned` in one synchronous read: the real instance held now, or null. A consumer
// that checked `isLive` and then awaited before using the proxy could otherwise land on the variant
// a save swapped in between.
export function pinnedIfLive<T extends object>(value: T | null | undefined): T | null {
  return isLive(value) ? pinned(value) : null
}
