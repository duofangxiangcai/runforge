// The in-process, per-principal snapshot behind RelayService's ERPNext status read for the sweep:
// a full read on the first pass and every FULL_RECONCILE_MS, incremental reads by `modified`
// watermark in between, with deletions pruned by a names-only read. In-process state: single
// replica. A plain class the facade constructs; never a Nest provider.
import { hdTicketToTicket, scalarText } from './hd-ticket-mapping'
import { HD_TICKET } from './erpnext-doctypes'
import type { FrappeClient } from './erpnext-ticket-reads'
import type { TicketStatusRow } from './relay-contract'
import { OptionalHdFields } from './erpnext-optional-fields'

// Sweep reads: one full read per hour, a small overlap for clock skew / commit lag on the filter.
const FULL_RECONCILE_MS = 60 * 60_000
const MODIFIED_OVERLAP_MS = 2 * 60_000

// ERPNext `modified` is a naive 'YYYY-MM-DD HH:MM:SS[.ffffff]'; shift it back as if it were UTC and
// format it the same way, so the string comparison on the server stays meaningful.
function subtractOverlap(modified: string): string {
  const t = Date.parse(modified.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return '1970-01-01 00:00:00'
  return new Date(t - MODIFIED_OVERLAP_MS).toISOString().replace('T', ' ').replace('Z', '')
}

export class ErpnextStatusSnapshots {
  private readonly snapshots = new Map<
    string,
    { rows: Map<string, TicketStatusRow>; watermark: string; fullAt: number }
  >()

  // Whether this instance has the workbench project fields (design record 2026-11-04, §5.1): an
  // instance without them is read without them, and its tickets name no project.
  private readonly projectFields = new OptionalHdFields()

  // One pass for `username` under `client`; resolves to the whole snapshot. A failed read (either
  // of the two) rejects with no snapshot or watermark change.
  async read(username: string, client: FrappeClient, timeZone: string): Promise<TicketStatusRow[]> {
    const now = Date.now()
    let snap = this.snapshots.get(username)
    const full = !snap || now - snap.fullAt >= FULL_RECONCILE_MS
    // Only the columns this row shape keeps; ERPNext projects to what was asked for, so a column
    // forgotten here (custom_repo!) would come back empty for every ticket.
    const fields = ['name', 'status', 'ticket_type', 'custom_repo', 'modified']
    const incremental = !full && !!snap
    const [docs, names] = await Promise.all([
      this.projectFields.list(fields, (asked) =>
        client.listDocs(
          HD_TICKET,
          undefined,
          asked,
          incremental
            ? { extraFilters: [['modified', '>=', subtractOverlap(snap!.watermark)]] }
            : undefined,
        ),
      ),
      incremental ? client.listDocs(HD_TICKET, undefined, ['name']) : Promise.resolve(null),
    ])
    const rows = docs.map((d) => {
      const t = hdTicketToTicket(d, [], [], [], [], timeZone)
      return {
        id: t.id,
        status: t.status,
        ticketType: t.ticketType,
        repo: t.repo,
        project: t.project,
        line: t.line,
        modified: t.modified,
      }
    })
    if (full || !snap) snap = { rows: new Map(), watermark: '', fullAt: now }
    if (names) {
      const alive = new Set(names.map((d) => scalarText(d.name)))
      for (const id of snap.rows.keys()) if (!alive.has(id)) snap.rows.delete(id)
    }
    for (const r of rows) {
      snap.rows.set(r.id, r)
      if (r.modified > snap.watermark) snap.watermark = r.modified
    }
    this.snapshots.set(username, snap)
    return [...snap.rows.values()]
  }
}
