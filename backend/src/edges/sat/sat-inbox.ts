import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { MrReviewService } from './mr-review.service'
import type { SatService } from './sat.types'
import type { SatSwitches } from './switches.service'
import { kbEventOf, type WikiObserver } from './wiki-observer.service'

// SAT learns of verified webhooks by polling SWP's view `webhook_inbox_v` (SWP §5, integration X33):
// no call between SWP and SAT. One cursor per consumer in `sat_cursor`; a consumer whose switch is
// closed does not advance (its backlog is taken when it reopens; the per-head / per-revision keys
// make a replay harmless). A consumer's first run starts at the newest row: history is not replayed.

interface InboxRow {
  id: string
  source: string
  object_ref: string
}

const BATCH = 50

export class SatInbox {
  private readonly log = new Logger('sat.inbox')

  constructor(
    private readonly pool: Pool,
    private readonly switches: SatSwitches,
    private readonly mr: MrReviewService,
    private readonly wiki: WikiObserver,
    private readonly knownWikis: readonly string[],
  ) {}

  async step(): Promise<number> {
    const v = await this.pool.query<{ ok: boolean }>(
      `select to_regclass('webhook_inbox_v') is not null as ok`,
    )
    if (!v.rows[0]?.ok) return 0
    let n = 0
    n += await this.consume('mr-review', 'gitlab', 'mr:', async (ref) => {
      const rest = ref.slice(3)
      const i = rest.lastIndexOf('/')
      const iid = Number(rest.slice(i + 1))
      if (i <= 0 || !Number.isInteger(iid)) return
      await this.mr.onMrEvent(rest.slice(0, i), iid)
    })
    n += await this.consume('wiki-observer', 'kb', 'kb:', async (ref) => {
      const e = kbEventOf(ref, this.knownWikis)
      if (e) await this.wiki.onEvent(e)
    })
    return n
  }

  private async consume(
    service: SatService,
    source: string,
    prefix: string,
    handle: (ref: string) => Promise<void>,
  ): Promise<number> {
    if (!(await this.switches.gate(service)).open) return 0
    await this.pool.query(
      `insert into sat_cursor (consumer, last_id) select $1, coalesce(max(id), 0) from webhook_inbox_v
       on conflict (consumer) do nothing`,
      [service],
    )
    const { rows } = await this.pool.query<InboxRow>(
      `select id::text, source, object_ref from webhook_inbox_v
        where id > (select last_id from sat_cursor where consumer = $1) and source = $2 and object_ref like $3
        order by id limit ${BATCH}`,
      [service, source, `${prefix}%`],
    )
    for (const r of rows) {
      try {
        await handle(r.object_ref)
      } catch (err) {
        this.log.warn(`${service}: event ${r.id} (${r.object_ref}) failed: ${errorMessage(err)}`)
      }
      await this.pool.query(`update sat_cursor set last_id = $2 where consumer = $1`, [
        service,
        r.id,
      ])
    }
    return rows.length
  }
}
