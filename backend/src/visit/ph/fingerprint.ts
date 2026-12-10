import { canonicalJson, type AnyPlugin, type Fingerprint } from './sdk'
import { sha256Hex } from '../../core/util/sha256'

// Hash of the plugin's own code: every function on the plugin object (own and prototype), by name,
// as the compiled source text. Changes when the plugin's code changes, not on unrelated deploys.
// ponytail: helpers a plugin imports are not covered (the design hashes a deterministic esbuild
// bundle with pack-local imports inlined); switch to bundling at image build when packs share code.
export function pluginCodeHash(plugin: AnyPlugin): string {
  const parts: string[] = []
  const seen = new Set<string>()
  for (let o: object | null = plugin; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) {
      if (name === 'constructor' || seen.has(name)) continue
      const value = (o as Record<string, unknown>)[name]
      if (typeof value === 'function') {
        seen.add(name)
        parts.push(`${name}:${value.toString()}`)
      }
    }
  }
  return sha256Hex(parts.sort().join('\n'))
}

// PH §9.3 (D-05). Covers the plugin's code and everything declared about it, not the image build.
export function pluginFingerprint(plugin: AnyPlugin, deps: readonly string[] = []): Fingerprint {
  const m = plugin.manifest as unknown as Record<string, unknown>
  const reasons = [...plugin.manifest.failureReasons].sort((a, b) => a.name.localeCompare(b.name))
  return `fp1:${sha256Hex(
    canonicalJson({
      v: 1,
      id: m.id,
      slot: m.slot,
      contractMajor: m.contractMajor,
      code: pluginCodeHash(plugin),
      deps: [...deps].sort(),
      failureReasons: reasons,
      factsIn: m.factsIn ?? null,
      factsOut: m.factsOut ?? null,
      produces: m.produces ?? null,
      command: m.command ?? null,
      paramsSchema: m.paramsSchema ?? null,
    }),
  )}`
}
