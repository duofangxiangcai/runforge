// Read helpers shared by the PKD Sources of every station: accepted Artifacts and Ledger entries.
import type { JsonValue, SourceRequest, SourceResult } from '../../../visit/ph/sdk'
import { portFailed, sized, str, type PortRead } from '../../lib/plugin'
import type { ArtifactReadPort, LedgerEntryView, LedgerReadPort } from './ports'

export const stationOf = (
  req: Pick<SourceRequest, 'visit' | 'params'>,
  key = 'station',
): string | null => {
  const s = str(req.params, key)
  if (s === 'self' || s === null) return req.visit?.station ?? null
  return s
}

const storeFailed = (reason: string, error: string): SourceResult =>
  portFailed({
    kind: 'failed',
    reason: reason === 'core/store:io' ? 'core/external:transient' : reason,
    evidence: { message: error },
  })

export type AcceptedArtifact = {
  station: string
  type: string
  hash: string
  ref: { id: string; hash: string; size: number; path: string }
  body: JsonValue
  inheritedFrom?: { runId: string }
  group?: string
}

/** The accepted Artifact of (station, type) with its body, or a Source result to return as is. */
export async function readAccepted(
  port: ArtifactReadPort,
  station: string,
  type: string,
): Promise<{ ok: true; value: AcceptedArtifact } | { ok: false; result: SourceResult }> {
  const r = await port.accepted({ station, type })
  if (r.kind === 'absent') return { ok: false, result: { kind: 'absent', why: r.why } }
  if (r.kind === 'failed') return { ok: false, result: storeFailed(r.reason, r.error) }
  let body: JsonValue = null
  if (port.readBody) {
    const b: PortRead<JsonValue> = await port.readBody(r.ref)
    if (b.kind === 'failed') return { ok: false, result: portFailed(b) }
    if (b.kind === 'content') body = b.value
  }
  return {
    ok: true,
    value: {
      station,
      type,
      hash: r.ref.hash,
      ref: r.ref,
      body,
      ...(r.inheritedFrom ? { inheritedFrom: r.inheritedFrom } : {}),
      ...(r.group ? { group: r.group } : {}),
    },
  }
}

export async function acceptedSource(
  port: ArtifactReadPort,
  station: string | null,
  type: string | null,
  maxBytes: number,
): Promise<SourceResult> {
  if (!station || !type)
    return {
      kind: 'failed',
      reason: 'content-invalid',
      detail: { message: 'params.station and params.type are required' },
    }
  const r = await readAccepted(port, station, type)
  return r.ok ? sized(r.value as unknown as JsonValue, maxBytes) : r.result
}

/** Ledger entries of this ticket; a failed read is failed, never an empty ledger (07 S6). */
export async function readLedgerEntries(
  port: LedgerReadPort,
  ledger: string,
  req: Pick<SourceRequest, 'run'>,
): Promise<{ ok: true; entries: LedgerEntryView[] } | { ok: false; result: SourceResult }> {
  const r = await port.read(ledger, { ticketRef: req.run.ticket.key })
  if (r.kind === 'failed') return { ok: false, result: storeFailed(r.reason, r.error) }
  return { ok: true, entries: r.entries }
}

export const entryJson = (e: LedgerEntryView): JsonValue => ({
  key: e.key,
  version: e.version,
  state: e.state,
  payload: (e.payload ?? null) as JsonValue,
  updatedAt: e.updatedAt,
})
