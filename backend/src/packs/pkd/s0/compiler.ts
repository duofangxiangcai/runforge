// pkd/compiler/spec-bundle (PKD §6.2): the spec Agent's `spec/**` files → the typed spec bundle
// (specs, acceptance, use cases, edge cases, reviewer notes), by the old station-0 `compile`.
import type { CompilerManifest, CompilerPlugin, JsonValue } from '../../../visit/ph/sdk'
import { isObj, manifestOf } from '../../lib/plugin'
import type { ArtifactSet, WorkspaceFile } from '../shared/spec/artifact-set'
import { compile } from '../shared/spec/parse'
import { proposedRepositoriesOf } from './lib/repository-coverage'

export const SPEC_BUNDLE = 'pkd.spec-bundle@1'
const PREFIX = 'spec/'

export interface SpecBundle extends ArtifactSet {
  // The repositories `spec/repositories.json` proposes, and the home from result.json (K-281).
  repositories: { home: string | null; proposed: string[] } | null
}

/** The deliverable's text files under `prefix`, path relative to it; null when one is not UTF-8. */
export function workspaceFiles(
  files: ReadonlyMap<string, Uint8Array>,
  prefix: string,
): WorkspaceFile[] | null {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const out: WorkspaceFile[] = []
  for (const [path, bytes] of files) {
    if (!path.startsWith(prefix)) continue
    try {
      out.push({ path: path.slice(prefix.length), content: decoder.decode(bytes) })
    } catch {
      return null
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export const SPEC_BUNDLE_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkd/compiler/spec-bundle'),
  compile({ deliverable }) {
    const files = workspaceFiles(deliverable.files, PREFIX)
    // A bundle that cannot be read at all is config (K-104, X-011); an Agent's malformed spec is not.
    if (files === null)
      return {
        kind: 'failed',
        reason: 'bundle-unreadable',
        detail: { message: 'a spec/ file is not UTF-8 text' },
      }
    if (files.length === 0)
      return {
        kind: 'failed',
        reason: 'bundle-unreadable',
        detail: { message: 'the deliverable carries no spec/ files' },
      }
    const res = compile(files.filter((f) => f.path !== 'repositories.json'))
    if (!res.ok)
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: {
          message: `spec bundle does not compile: ${res.cause}`,
          data: { cause: res.cause },
        },
      }
    const reposFile = files.find((f) => f.path === 'repositories.json')
    const home =
      isObj(deliverable.resultJson) && typeof deliverable.resultJson.repo === 'string'
        ? deliverable.resultJson.repo
        : null
    const body: SpecBundle = {
      ...res.set,
      repositories: reposFile
        ? { home, proposed: proposedRepositoriesOf(reposFile.content) }
        : null,
    }
    return {
      kind: 'compiled',
      artifacts: [
        {
          type: SPEC_BUNDLE,
          body: body as unknown as JsonValue,
          files: files.map((f) => PREFIX + f.path),
        },
      ],
      refusals: [],
    }
  },
}
