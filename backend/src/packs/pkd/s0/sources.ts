// S0 `spec` Sources (PKD §6.1) and the flow-header intake Source. Pure reads through ports; no store
// handle (P4). Shared Sources that later stations also read (artifact, reentry, previous-deliverable,
// kb) are registered here once.
import type { JsonValue, SourceManifest, SourcePlugin } from '../../../visit/ph/sdk'
import {
  callContext,
  fromPort,
  isObj,
  manifestOf,
  sized,
  str,
  strList,
  unconfigured,
} from '../../lib/plugin'
import type {
  ArtifactReadPort,
  GitHostReadPort,
  LedgerReadPort,
  TicketFactsView,
  TicketReadPort,
  WikiReadPort,
} from '../shared/ports'
import {
  acceptedSource,
  entryJson,
  readLedgerEntries,
  readAccepted,
  stationOf,
} from '../shared/sources'

const m = (id: string) => manifestOf<SourceManifest>(id)

// Ticket type filter: `default` excludes Bug, `bugfix` takes only Bug (F-179); never both.
export function admitsIssueType(params: JsonValue, ticketType: string): boolean {
  const f = isObj(params) && isObj(params.issueTypes) ? params.issueTypes : null
  if (!f) return true
  const only = strList(f.only)
  if (only.length > 0) return only.includes(ticketType)
  return !strList(f.exclude).includes(ticketType)
}

const ticketJson = (t: TicketFactsView): JsonValue => ({
  key: t.ref,
  source: t.source,
  title: t.title,
  body: t.description,
  type: t.ticketType,
  status: t.status,
  repo: t.repo,
  project: t.project,
  requester: t.creator,
  assignees: t.assignees,
  attachments: t.attachments ?? [],
  modifiedUtc: t.modifiedUtc,
})

export const INTAKE_TICKETS: SourcePlugin = {
  manifest: m('pkd/source/intake-tickets'),
  async read(req, ports) {
    const port = ports['ticket.read'] as TicketReadPort
    const since =
      str(req.params, 'since') ??
      new Date(Date.parse(req.meta.now) - 24 * 3600 * 1000).toISOString()
    const named = str(req.params, 'source') ?? (req.run.ticket.system || null)
    // No source named (the intake round has no ticket yet): every configured source, ERPNext alone when
    // the port cannot say. One source failing fails the read: an empty list would read as "no new tickets".
    const sources = (named ? [named] : (port.intakeSources?.() ?? ['erpnext'])) as Array<
      'erpnext' | 'jira' | 'internal'
    >
    const all: TicketFactsView[] = []
    for (const source of sources) {
      const r = await port.listIntake(source, since, callContext(req))
      if (r.kind === 'failed') return fromPort(r, this.manifest.maxBytes, () => [])
      if (r.kind === 'content') all.push(...r.value)
    }
    return sized(
      all.filter((t) => admitsIssueType(req.params, t.ticketType)).map(ticketJson),
      this.manifest.maxBytes,
    )
  },
}

export const TICKET: SourcePlugin = {
  manifest: m('pkd/source/ticket'),
  async read(req, ports) {
    const port = ports['ticket.read'] as TicketReadPort
    const r = await port.readTicket(req.run.ticket.key, callContext(req))
    // A 404 is never `absent`: the ticket is gone, a config fact a person resolves.
    if (r.kind === 'absent' || (r.kind === 'failed' && r.reason === 'core/external:not-found')) {
      return {
        kind: 'failed',
        reason: 'ticket-deleted',
        detail: { message: `ticket ${req.run.ticket.key} no longer exists at the source` },
      }
    }
    return fromPort(r, this.manifest.maxBytes, ticketJson)
  },
}

export const TICKET_AMENDMENTS: SourcePlugin = {
  manifest: m('pkd/source/ticket-amendments'),
  async read(req, ports) {
    const port = ports['ticket.read'] as TicketReadPort
    if (!port.readAmendments) return unconfigured('ticket amendments')
    const r = await port.readAmendments(req.run.ticket.key, callContext(req))
    // Only suggestions a person accepted reach the spec, each marked as advisor-sourced (K-053).
    return fromPort(r, this.manifest.maxBytes, (list) =>
      list
        .filter((a) => !!a.acceptedBy)
        .map((a) => ({
          text: a.text,
          sourceMarker: 'advisor',
          acceptedBy: a.acceptedBy,
          acceptedAt: a.acceptedAt,
        })),
    )
  },
}

export const CLARIFICATION_ANSWERS: SourcePlugin = {
  manifest: m('pkd/source/clarification-answers'),
  async read(req, ports) {
    const port = ports['ticket.read'] as TicketReadPort
    if (!port.readClarificationAnswers) return unconfigured('clarification answers')
    const r = await port.readClarificationAnswers(req.run.ticket.key, callContext(req))
    return fromPort(r, this.manifest.maxBytes, (list) => list.map((a) => ({ ...a })))
  },
}

export const KB: SourcePlugin = {
  manifest: m('pkd/source/kb'),
  async read(req, ports) {
    const port = ports['wiki.read'] as WikiReadPort
    const q = str(req.params, 'query') ?? req.run.ticket.key
    const limit =
      typeof (req.params as { limit?: unknown })?.limit === 'number'
        ? (req.params as { limit: number }).limit
        : 10
    const r = await port.search(q, limit, callContext(req))
    return fromPort(r, this.manifest.maxBytes, (hits) => ({
      query: q,
      hits: hits.map((h) => ({ ...h })),
    }))
  },
}

export const REPO_CANDIDATES: SourcePlugin = {
  manifest: m('pkd/source/repo-candidates'),
  async read(req, ports) {
    const port = ports['gitHost.read'] as GitHostReadPort
    if (!port.discoverRepoCandidates) return unconfigured('repository discovery')
    const r = await port.discoverRepoCandidates(req.run.repo, req.run.ticket.key, callContext(req))
    // `[]` is a real answer: single repository (K-281).
    return fromPort(r, this.manifest.maxBytes, (list) =>
      list.filter((c) => c.repo !== req.run.repo).map((c) => ({ ...c })),
    )
  },
}

export const REENTRY: SourcePlugin = {
  manifest: m('pkd/source/reentry'),
  async read(req, ports) {
    if (!req.visit?.reentry) return { kind: 'notApplicable' }
    const artifacts = ports['artifact.read'] as ArtifactReadPort
    const ledger = ports['ledger.read'] as LedgerReadPort
    const reopened: JsonValue[] = []
    for (const type of strList(isObj(req.params) ? req.params.types : undefined)) {
      const a = await readAccepted(artifacts, req.visit.station, type)
      if (a.ok) reopened.push({ type, hash: a.value.hash })
      else if (a.result.kind === 'failed') return a.result
    }
    // The accepted spec versions: what a collateral change is measured against (K-315).
    const specs = await readLedgerEntries(ledger, 'accepted-specs', req)
    if (!specs.ok) return specs.result
    return sized(
      {
        station: req.visit.station,
        visitN: req.visit.n,
        reopened,
        acceptedSpecs: specs.entries.map(entryJson),
      },
      this.manifest.maxBytes,
    )
  },
}

export const PREVIOUS_DELIVERABLE: SourcePlugin = {
  manifest: m('pkd/source/previous-deliverable'),
  async read(req, ports) {
    const type = str(req.params, 'type')
    const station = req.visit?.station ?? null
    return acceptedSource(
      ports['artifact.read'] as ArtifactReadPort,
      station,
      type,
      this.manifest.maxBytes,
    )
  },
}

export const ARTIFACT: SourcePlugin = {
  manifest: m('pkd/source/artifact'),
  async read(req, ports) {
    // Plan members resolve to the lead's Artifact (STO read view, sliced by `group`, K-284).
    return acceptedSource(
      ports['artifact.read'] as ArtifactReadPort,
      stationOf(req),
      str(req.params, 'type'),
      this.manifest.maxBytes,
    )
  },
}

export const S0_SOURCES: SourcePlugin[] = [
  INTAKE_TICKETS,
  TICKET,
  TICKET_AMENDMENTS,
  CLARIFICATION_ANSWERS,
  KB,
  REPO_CANDIDATES,
  REENTRY,
  PREVIOUS_DELIVERABLE,
  ARTIFACT,
]
