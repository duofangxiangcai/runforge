// S2 `implement` Sources (PKD §6.1): unit brief, diff, path policy, upstream version.
import type { JsonValue, SourceManifest, SourcePlugin } from '../../../visit/ph/sdk'
import {
  callContext,
  fromPort,
  isObj,
  manifestOf,
  sized,
  str,
  unconfigured,
} from '../../lib/plugin'
import type {
  ArtifactReadPort,
  ConfigRepoReadPort,
  DiffFileView,
  GitHostReadPort,
} from '../shared/ports'
import { readAccepted, stationOf } from '../shared/sources'
import { isCiPath, isLockfile, isManifestPath, isTestPath } from '../shared/lib/path-kinds'

const m = (id: string) => manifestOf<SourceManifest>(id)

/** The intrinsic classes of a changed path; `ui` and `sensitive` come from the path policy. */
export function pathClasses(path: string): string[] {
  const c: string[] = []
  if (isTestPath(path)) c.push('test')
  if (isCiPath(path)) c.push('ci')
  if (isLockfile(path)) c.push('lockfile')
  if (isManifestPath(path)) c.push('manifest')
  return c
}

export interface DiffFact {
  repo: string
  base: string
  head: string
  files: Array<DiffFileView & { classes: string[] }>
  commits: Array<{ sha: string; subject: string; body: string; trailers: Record<string, string> }>
}

// The change of this Run (or Unit) against its merge base, every path classified.
export const DIFF: SourcePlugin = {
  manifest: m('pkd/source/diff'),
  async read(req, ports) {
    const port = ports['gitHost.read'] as GitHostReadPort
    if (!port.compare) return unconfigured('compare (diff against the merge base)')
    if (!req.ref.sha) return { kind: 'absent', why: 'no change ref yet' }
    // `base` '' = the merge base with the Run's target branch, resolved by the port.
    const r = await port.compare(
      req.run.repo,
      str(req.params, 'base') ?? '',
      req.ref.sha,
      callContext(req),
    )
    return fromPort(r, this.manifest.maxBytes, (d) => {
      const fact: DiffFact = {
        repo: req.run.repo,
        base: d.base,
        head: d.head,
        files: d.files.map((f) => ({ ...f, classes: pathClasses(f.path) })),
        commits: d.commits,
      }
      return fact as unknown as JsonValue
    })
  },
}

export const PATH_POLICY: SourcePlugin = {
  manifest: m('pkd/source/path-policy'),
  async read(req, ports) {
    const port = ports['configRepo.read'] as ConfigRepoReadPort
    if (!port.readPathPolicy) return unconfigured('the path policy')
    const r = await port.readPathPolicy(req.run.repo, callContext(req))
    return fromPort(r, this.manifest.maxBytes, (p) => ({ ...p }) as unknown as JsonValue)
  },
}

// F-167: one Unit's brief and contract slice from the accepted unit list (members: the lead's).
export const UNIT_BRIEF: SourcePlugin = {
  manifest: m('pkd/source/unit-brief'),
  async read(req, ports) {
    if (!req.unit)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'unit-brief is read per Unit; no unit given' },
      }
    const station = str(req.params, 'station') ?? 'plan'
    const a = await readAccepted(
      ports['artifact.read'] as ArtifactReadPort,
      station,
      'pkd.unit-list@1',
    )
    if (!a.ok) return a.result
    const body = a.value.body
    const units = isObj(body) && Array.isArray(body.units) ? body.units : []
    const unit = units.find((u) => isObj(u) && u.key === req.unit)
    if (!unit)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: `unit ${req.unit} is not in the accepted unit list` },
      }
    return sized(
      {
        unit: req.unit,
        brief: unit,
        listHash: a.value.hash,
        ...(a.value.group ? { group: a.value.group } : {}),
      },
      this.manifest.maxBytes,
    )
  },
}

// 06 #16: the watched upstream Artifact's current accepted version.
export const UPSTREAM_VERSION: SourcePlugin = {
  manifest: m('pkd/source/upstream-version'),
  async read(req, ports) {
    const station = stationOf(req)
    const type = str(req.params, 'type')
    if (!station || !type)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'params.station and params.type are required' },
      }
    const r = await (ports['artifact.read'] as ArtifactReadPort).accepted({ station, type })
    if (r.kind === 'absent') return { kind: 'absent', why: r.why }
    if (r.kind === 'failed')
      return {
        kind: 'failed',
        reason: 'port-transient',
        detail: { message: r.error, raw: r.reason },
      }
    return sized({ station, type, hash: r.ref.hash }, this.manifest.maxBytes)
  },
}

export const S2_SOURCES: SourcePlugin[] = [DIFF, PATH_POLICY, UNIT_BRIEF, UPSTREAM_VERSION]
