import type { Spec } from '../../shared/spec/artifact-set'
import { escapeRegExp } from '../../../lib/util'

// AIWB-9 (2026-11-06): the spec agent proposed `sampleapp-pca` in `repositories.json` and wrote specs
// for the frontend alone; the person at the gate rejected the round for exactly that. Every
// repository the proposal names besides the home gets work, so each needs a spec that names it.
//
// A spec names a repository by its path or by the name after its last `/`, in any case, as a whole
// word: the spec format has no repository field, and a spec that says what changes in a repository
// names it. Kept free of the proposal parser (`../compile/repositories-proposal.ts`), whose imports
// would follow it into the mounted `prepanel-check.js`.

/** The proposal and the home the coverage is checked against. */
export interface RepositoryCoverage {
  proposed: readonly string[]
  home: string
}

// A name stands as a whole word when no letter, digit, `_`, `-` or `/` continues it on either side.
const namedIn = (name: string, text: string): boolean =>
  new RegExp(String.raw`(?<![\w/-])${escapeRegExp(name)}(?![\w/-])`, 'i').test(text)

const namesOf = (repo: string): string[] => {
  const last = repo.split('/').pop() ?? repo
  return last === repo ? [repo] : [repo, last]
}

/** The proposed repositories besides the home that no spec names, in proposal order. */
export function repositoriesWithoutSpec(
  specs: readonly Pick<Spec, 'body'>[],
  proposed: readonly string[],
  home: string,
): string[] {
  const others = [...new Set(proposed)].filter((r) => r.toLowerCase() !== home.toLowerCase())
  return others.filter(
    (repo) => !specs.some((s) => namesOf(repo).some((name) => namedIn(name, s.body))),
  )
}

/**
 * The repositories a `repositories.json` text proposes; none for a file that does not parse or has
 * no `repos` list. The round reads the file with the full parser; this reader is the workspace
 * script's, which only needs the names.
 */
export function proposedRepositoriesOf(text: string): string[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  const repos = (raw as { repos?: unknown } | null)?.repos
  if (!Array.isArray(repos)) return []
  return repos.flatMap((r) => {
    const repo = (r as { repo?: unknown } | null)?.repo
    return typeof repo === 'string' && repo.trim() !== '' ? [repo] : []
  })
}
