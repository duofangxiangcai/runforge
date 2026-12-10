import { readFailed, readOk, type ReadOutcome } from '../read-outcome'

// A `package.json` as the dependency scan needs it (design record 2026-11-04, §7.1): what the
// package is called (what it produces) and every dependency it declares, with the version range,
// per section. It sits beside `harness/station2/evidence/manifest.ts`, which answers names only for
// station 2 and keeps its callers' behaviour; the section list is the same.

export const NPM_DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

export type NpmDependencySection = (typeof NPM_DEPENDENCY_SECTIONS)[number]

export interface NpmDependency {
  section: NpmDependencySection
  name: string
  version: string
}

export interface NpmManifest {
  name?: string
  version?: string
  // As written: literal paths and globs. The reader of a repository follows the literal ones.
  workspaces?: string[]
  // In the manifest's own order, section by section.
  dependencies: NpmDependency[]
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []

/** One `package.json` read into its name, version, workspaces and dependencies. */
export function readNpmManifest(text: string): ReadOutcome<NpmManifest, 'malformed'> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return readFailed('malformed')
  }
  if (!isObject(parsed)) return readFailed('malformed')
  const dependencies: NpmDependency[] = []
  for (const section of NPM_DEPENDENCY_SECTIONS) {
    const block = parsed[section]
    if (!isObject(block)) continue
    for (const [name, version] of Object.entries(block)) {
      if (typeof version === 'string') dependencies.push({ section, name, version })
    }
  }
  const ws = parsed.workspaces
  const workspaces = Array.isArray(ws)
    ? strings(ws)
    : isObject(ws)
      ? strings(ws.packages)
      : undefined
  return readOk({
    ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
    ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
    ...(workspaces !== undefined ? { workspaces } : {}),
    dependencies,
  })
}
