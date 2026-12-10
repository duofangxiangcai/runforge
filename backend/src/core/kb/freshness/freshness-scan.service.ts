import { Logger } from '@nestjs/common'
import type { NotificationPort } from '../../../notification/notification.port'
import { principalOf } from '../../identity/principal'
import type { AuditStore } from '../../audit/audit.store'
import { kbOwnerOf, type KbOwners } from '../kb-owners'
import type { WriteCorpusPort } from '../write/write-corpus'
import {
  scanWiki,
  type Finding,
  type FreshnessReport,
  type UnresolvedReference,
} from './freshness-scan'
import type { GitProbe } from './git-probe'

import { errorMessage } from '../../util/error-message'
import { sha256Hex } from '../../util/sha256'
// Runs the scan for every wiki `kb-owners.json` lists, tells each wiki's owner, and writes one audit
// row per wiki. It reads and reports; it has no agent to start and no page to write (`UC-KNOW-23`:
// "the job triggers no agent", "a rewrite that nobody asked for is how silent information loss
// happens"). A candidate becomes a change only when the owner starts one, through the ordinary draft
// chain.

// No human is present, and the audit row must not name one.
export const FRESHNESS_ACTOR = 'kb-freshness-bot'
export const FRESHNESS_ACTION = 'kb.freshness.scan'

const SUMMARY_LINES = 10
const AUDIT_FINDINGS = 20

export type Delivery = 'sent' | 'no-addressee' | 'nothing-to-report' | 'no-pages' | 'failed'

export interface FreshnessDeps {
  owners: KbOwners
  corpus: WriteCorpusPort
  lastEdited: (wiki: string, path: string) => Promise<string | undefined>
  roots: readonly string[]
  probe: GitProbe
  notifications: NotificationPort
  audit: Pick<AuditStore, 'append'>
  now?: () => Date
}

const label = (finding: Finding): string => `${finding.page} (${finding.repo}:${finding.glob})`

const findingsOf = (report: FreshnessReport) => [
  ...report.drift.map((f) => ({ kind: 'drift' as const, finding: f })),
  ...report.dangling.map((f) => ({ kind: 'dangling' as const, finding: f })),
  ...report.unresolved.map((f) => ({ kind: 'unresolved' as const, finding: f })),
]

export const titleOf = (report: FreshnessReport): string =>
  `Knowledge freshness: ${report.wiki} — ${report.drift.length} drift, ` +
  `${report.dangling.length} dangling, ${report.unresolved.length} unchecked`

function summaryLine({ kind, finding }: ReturnType<typeof findingsOf>[number]): string {
  if (kind === 'drift') return `may be out of date: ${label(finding)}`
  if (kind === 'dangling') return `points at code that no longer exists: ${label(finding)}`
  return `could not be checked: ${label(finding)}: ${(finding as UnresolvedReference).reason}`
}

// What the owner reads. At most ten lines, with the rest counted, because a list nobody can take in
// is a list nobody reads.
export function summaryOf(report: FreshnessReport): string {
  const lines = findingsOf(report).map(summaryLine)
  const shown = lines.slice(0, SUMMARY_LINES)
  const more = lines.length - shown.length
  return [...shown, ...(more > 0 ? [`... and ${more} more`] : [])].join('\n')
}

// The notification's idempotency key. The same set of findings on the next run is the same
// notification and the outbox absorbs the repeat; a changed set is a new one. The number of commits
// is deliberately not part of it: a page gaining another commit is not a new finding.
export function digestOf(report: FreshnessReport): string {
  const keys = findingsOf(report)
    .map(({ kind, finding }) => `${kind}|${finding.page}|${finding.repo}|${finding.glob}`)
    .sort((a, b) => Number(a > b) - Number(a < b))
  return sha256Hex(keys.join('\n')).slice(0, 16)
}

export class FreshnessScanService {
  private readonly logger = new Logger(FreshnessScanService.name)

  constructor(private readonly deps: FreshnessDeps) {}

  async run(): Promise<FreshnessReport[]> {
    const reports: FreshnessReport[] = []
    for (const { wiki } of this.deps.owners.wikis) {
      try {
        const pages = await this.deps.corpus.pages([wiki])
        const report = await scanWiki({
          wiki,
          pages,
          lastEdited: (path) => this.deps.lastEdited(wiki, path),
          roots: this.deps.roots,
          probe: this.deps.probe,
          now: this.deps.now,
        })
        // The corpus matches `wiki:<wiki>/` by prefix, so a name that is not the configured path
        // finds nothing. "No pages" must not read as "no drift" (W-59): own delivery value.
        if (pages.length === 0) {
          this.logger.warn(`Freshness scan of ${wiki} found no pages: is the wiki name right?`)
        }
        const delivery = pages.length === 0 ? 'no-pages' : await this.deliver(report)
        this.record(report, delivery)
        reports.push(report)
      } catch (error) {
        // One wiki failing is not a reason to skip the others, and it is not silence either.
        const message = errorMessage(error)
        this.logger.warn(`Freshness scan of ${wiki} failed: ${message}`)
        this.audit(wiki, 'error', { message })
      }
    }
    return reports
  }

  private async deliver(report: FreshnessReport): Promise<Delivery> {
    if (findingsOf(report).length === 0) return 'nothing-to-report'
    const owner = kbOwnerOf(this.deps.owners, report.wiki)
    if (owner === undefined) return 'no-addressee'
    try {
      await this.deps.notifications.publish({
        kind: 'kb.freshness',
        dedupeKey: `kb.freshness:${report.wiki}:${digestOf(report)}`,
        audience: { kind: 'principal', principal: principalOf('user', owner) },
        subject: {
          title: titleOf(report),
          summary: summaryOf(report),
        },
        link: null,
        severity: 'warning',
      })
      return 'sent'
    } catch (error) {
      this.logger.warn(`Could not publish the freshness list for ${report.wiki}: ${String(error)}`)
      return 'failed'
    }
  }

  private record(report: FreshnessReport, delivery: Delivery): void {
    this.audit(report.wiki, 'ok', {
      pagesExamined: report.pagesExamined,
      withoutRecord: report.withoutRecord,
      drift: report.drift.length,
      dangling: report.dangling.length,
      unresolved: report.unresolved.length,
      delivery,
      // The page's last edit is the index's `sourceLastModified`, which is when the index first
      // stored the current text, not a git edit time. A re-index resets every baseline.
      editedAtBasis: 'index-first-seen',
      findings: [...findingsOf(report).map(({ kind, finding }) => ({ kind, ...finding }))].slice(
        0,
        AUDIT_FINDINGS,
      ),
    })
  }

  private audit(wiki: string, outcome: 'ok' | 'error', detail: Record<string, unknown>): void {
    try {
      this.deps.audit.append({
        actor: FRESHNESS_ACTOR,
        action: FRESHNESS_ACTION,
        target: wiki,
        outcome,
        detail,
      })
    } catch (error) {
      this.logger.warn(`audit append failed for the freshness scan of ${wiki}: ${String(error)}`)
    }
  }
}
