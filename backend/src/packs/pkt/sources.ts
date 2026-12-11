// PKT Sources (PKT §4): repository evidence for triage, the runtime binding for config and start admit.
import type { SourceManifest, SourcePlugin, SourceResult } from '../../visit/ph/sdk'
import { callContext, isObj, manifestOf, portFailed, sized, str, unconfigured } from '../lib/plugin'
import { commandText } from './lib/binding-format'
import { scanEvidence } from './lib/evidence'
import type { ConfigRepoReadView, Ctx, GitHostReadView } from './lib/ports'

const m = (id: string) => manifestOf<SourceManifest>(id)
const FILE_MAX = 256 * 1024

/** Why a probe-mode read of an unbound repository is absent; pkt/rule/repo-without-binding keys on it. */
export const NO_BINDING = 'no-binding'

/** pkt.runtime-binding@1: an active binding and the profile it names (commands as text). */
export interface RuntimeBindingFact {
  repo: string
  profileKey: string
  image: string
  commands: Record<string, string>
  configRev: string
}

// F-238: build and run evidence of the Run's repository at the change ref (HEAD when unresolved).
export const REPO_EVIDENCE: SourcePlugin = {
  manifest: m('pkt/source/repo-evidence'),
  async read(req, ports) {
    const port = ports['gitHost.read'] as GitHostReadView
    const ctx = callContext(req)
    const ref = str(req.params, 'ref') ?? req.ref.sha ?? 'HEAD'
    const r = await scanEvidence(
      {
        ...(port.listTree
          ? { listTree: (repo, at, maxDepth) => port.listTree!(repo, at, { maxDepth }, ctx) }
          : {}),
        readFile: (repo, at, path) => port.readFile(repo, at, path, FILE_MAX, ctx),
      },
      req.run.repo,
      ref,
    )
    if (r.kind === 'failed') return portFailed(r)
    if (r.kind === 'absent')
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: `repository ${req.run.repo} at ${ref}: ${r.why}` },
      }
    return sized(r.value as never, this.manifest.maxBytes)
  },
}

/** The active binding of `repo`, null when it has none, or a Source result to return as is. */
export async function readBinding(
  port: ConfigRepoReadView,
  repo: string,
  ctx: Ctx,
): Promise<RuntimeBindingFact | null | { result: SourceResult }> {
  if (!port.readRuntimeBinding || !port.readRuntimeProfile)
    return { result: unconfigured('configRepo.read.readRuntimeBinding/readRuntimeProfile') }
  const b = await port.readRuntimeBinding(repo, ctx)
  if (b.kind === 'failed') return { result: portFailed(b) }
  if (b.kind === 'absent' || !b.value.active || !b.value.profileKey) return null
  const p = await port.readRuntimeProfile({ repo, name: b.value.profileKey }, ctx)
  // The binding names a profile not merged yet (unknown) or not active for this repository: not active.
  if (p.kind === 'absent' || (p.kind === 'failed' && p.reason === 'core/external:profile-unknown'))
    return null
  if (p.kind === 'failed') return { result: portFailed(p) }
  const commands: Record<string, string> = {}
  for (const [k, v] of Object.entries(p.value.commands)) {
    const t = commandText(v)
    if (t !== undefined) commands[k] = t
  }
  return {
    repo,
    profileKey: p.value.profileKey,
    image: p.value.image,
    commands,
    configRev: p.value.configRev,
  }
}

// K-387, F-241, W5. Await mode (default; the config station's `bind` phase): no active binding is
// failed `binding-not-active` (infra-resumable → Hold(awaiting) until pkt/rule/binding-observed holds).
// `params.mode: probe` (start admit, the binding view): no binding is absent `no-binding`.
export const RUNTIME_BINDING: SourcePlugin = {
  manifest: m('pkt/source/runtime-binding'),
  async read(req, ports) {
    const probe = isObj(req.params) && req.params.mode === 'probe'
    const repo = str(req.params, 'repo') ?? req.run.repo
    const r = await readBinding(ports['configRepo.read'] as ConfigRepoReadView, repo, {
      ...callContext(req),
      fresh: true,
    })
    if (r && 'result' in r) return r.result
    if (!r) {
      return probe
        ? { kind: 'absent', why: NO_BINDING }
        : {
            kind: 'failed',
            reason: 'binding-not-active',
            detail: { message: `repository ${repo} has no active runtime binding` },
          }
    }
    return sized(r as never, this.manifest.maxBytes)
  },
}

export const PKT_SOURCES: SourcePlugin[] = [REPO_EVIDENCE, RUNTIME_BINDING]
