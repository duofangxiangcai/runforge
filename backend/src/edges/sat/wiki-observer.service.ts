import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { WikiPort } from '../ext/ports/wiki/wiki.port'
import type { SatSwitches, SourceHealth } from './switches.service'

// Wiki observer (SAT §1 `wiki-observer`, inv 5): never blocks a write. For each verified KB event
// (SWP inbox ref `kb:<wiki project>/<slug>`) it re-reads the page, re-indexes it (the KB library's
// refresh, `reindex` below), records the revision in wiki_index_state, and reports a revision no
// `wiki_authorization` row covers (a write that did not come through the S6 one-time authorisation)
// in wiki_unauthorised_write. The daily freshness scan re-reads every known page and treats a
// changed revision like an event, so a missed webhook is caught. Its own failures only raise
// `sat-source-unreadable` (after 3 in a row).

export interface VerifiedKbEvent {
  wiki: string
  slug: string
}
export type Reindex = (wiki: string, slug: string) => Promise<void>

export type WikiEventOutcome = 'indexed' | 'unauthorised' | 'unchanged' | 'refused' | 'failed'

/** SWP's object ref for a KB hook, `kb:<project path>/<slug>`; the slug may itself contain '/'. */
export function kbEventOf(ref: string, knownWikis: readonly string[]): VerifiedKbEvent | null {
  if (!ref.startsWith('kb:')) return null
  const rest = ref.slice(3)
  const wiki = [...knownWikis]
    .sort((a, b) => b.length - a.length)
    .find((w) => rest.startsWith(`${w}/`))
  if (wiki) return { wiki, slug: rest.slice(wiki.length + 1) }
  const i = rest.lastIndexOf('/')
  if (i <= 0 || i === rest.length - 1 || rest.includes('?')) return null
  return { wiki: rest.slice(0, i), slug: rest.slice(i + 1) }
}

export class WikiObserver {
  private readonly log = new Logger('sat.wiki-observer')

  constructor(
    private readonly pool: Pool,
    private readonly switches: SatSwitches,
    private readonly sources: SourceHealth,
    private readonly wiki: Pick<WikiPort, 'read'> | null,
    private readonly reindex: Reindex | null,
  ) {}

  async onEvent(e: VerifiedKbEvent, opts: { fromScan?: boolean } = {}): Promise<WikiEventOutcome> {
    if (!(await this.switches.gate('wiki-observer')).open) return 'refused'
    if (!this.wiki) return 'failed'
    const page = `${e.wiki}:${e.slug}`
    try {
      const r = await this.wiki.read(page, { correlation: {}, fresh: true })
      if (r.kind === 'failed') {
        await this.sources.failed('wiki-observer', r.reason)
        await this.pool.query(
          `insert into wiki_index_state (page, revision, fresh, last_error) values ($1, '', false, $2)
           on conflict (page) do update set fresh = false, last_error = excluded.last_error`,
          [page, r.reason],
        )
        return 'failed'
      }
      await this.sources.ok('wiki-observer')
      if (r.kind === 'absent') {
        await this.pool.query(`delete from wiki_index_state where page = $1`, [page])
        if (this.reindex) await this.reindex(e.wiki, e.slug)
        return 'indexed'
      }
      const revision = r.value.revision
      const prev = await this.pool.query<{ revision: string }>(
        `select revision from wiki_index_state where page = $1`,
        [page],
      )
      const known = prev.rows[0]?.revision
      if (known === revision) return 'unchanged'
      if (this.reindex) await this.reindex(e.wiki, e.slug)
      await this.pool.query(
        `insert into wiki_index_state (page, revision, indexed_at, fresh, last_error) values ($1, $2, now(), true, null)
         on conflict (page) do update set revision = excluded.revision, indexed_at = now(), fresh = true, last_error = null`,
        [page, revision],
      )
      // A scan's first sight of a page is a baseline, not a write.
      if (opts.fromScan && known === undefined) return 'indexed'
      const auth = await this.pool.query(
        `select 1 from wiki_authorization where page = $1 and revision = $2 limit 1`,
        [page, revision],
      )
      if (auth.rowCount) return 'indexed'
      await this.pool.query(
        `insert into wiki_unauthorised_write (page, revision, author) values ($1, $2, null) on conflict (page, revision) do nothing`,
        [page, revision],
      )
      this.log.warn(`unauthorised wiki write page=${page} revision=${revision}`)
      return 'unauthorised'
    } catch (err) {
      await this.sources.failed('wiki-observer', errorMessage(err))
      return 'failed'
    }
  }

  /** Daily scan: every page this observer knows is re-read; a changed revision counts as an event. */
  async freshnessScan(): Promise<number> {
    if (!(await this.switches.gate('wiki-observer')).open) return 0
    const { rows } = await this.pool.query<{ page: string }>(
      `select page from wiki_index_state order by page`,
    )
    let changed = 0
    for (const { page } of rows) {
      const i = page.indexOf(':')
      const out = await this.onEvent(
        { wiki: page.slice(0, i), slug: page.slice(i + 1) },
        { fromScan: true },
      )
      if (out === 'indexed' || out === 'unauthorised') changed++
    }
    return changed
  }
}
