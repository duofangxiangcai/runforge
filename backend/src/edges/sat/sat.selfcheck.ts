// SAT selfcheck. Run from backend/ with required env/DB: set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/edges/sat/sat.selfcheck.ts
// 1. SAT cannot move a Run: no SAT file value-imports ENG, VEX or HAC (the Run write paths), and no
//    SAT table has a foreign key into any table (inv 1, FF-10).
// 2. Kill switches: with a service's switch off (and while shed) every entry point refuses before
//    any port or model call; a manual off wins over shed; turning it on again works.
// 3. Advisor daily cap, suggestion accept with version check, advisor_amendment shows only accepted.
// 4. MR review idempotent per head (one comment, second call `duplicate`); every model call carries
//    purpose = service name and no Run attribution.
// Touches the shared sat_switch rows and today's advisor_daily row; both are restored at the end.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell'
import type { ModelGateway } from '../../runtime/mgw/mgw.types'
import type { GitHostPort } from '../ext/ports/gitlab/git-host.port'
import type { TicketPort } from '../ext/ports/ticket/ticket.port'
import type { WikiPort } from '../ext/ports/wiki/wiki.port'
import { AdvisorService } from './advisor.service'
import { DocSessionService } from './doc-session.service'
import { MrReviewService } from './mr-review.service'
import { RecordingService } from './recording.service'
import { SAT_SERVICES, satConfigFromEnv } from './sat.types'
import { SatSwitches, SourceHealth } from './switches.service'
import { WikiObserver } from './wiki-observer.service'
import './sat.schema'

const SRC = join(__dirname, '..', '..')
const FORBIDDEN = ['engine/eng', 'visit/vex', 'engine/hac']

function noRunWritePath(): void {
  const files: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (n.endsWith('.ts') && !n.endsWith('.selfcheck.ts')) files.push(p)
    }
  }
  walk(__dirname)
  const hits: string[] = []
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    for (const m of text.matchAll(
      /^\s*(?:import|export)\s+(type\s+)?[^'"]*?from\s*['"]([^'"]+)['"]/gm,
    )) {
      if (m[1] || !m[2].startsWith('.')) continue
      const base = resolve(dirname(f), m[2])
      const target = [base, `${base}.ts`, join(base, 'index.ts')].find((c) => existsSync(c)) ?? base
      const rel = relative(SRC, target).split('\\').join('/')
      if (FORBIDDEN.some((p) => rel === p || rel.startsWith(`${p}/`)))
        hits.push(`${relative(SRC, f)} -> ${m[2]}`)
    }
  }
  assert.deepEqual(hits, [], `SAT reaches a Run write path: ${hits.join(', ')}`)
  console.log(`no Run write path: ok (${files.length} files)`)
}

async function main(): Promise<void> {
  noRunWritePath()
  // a throwaway schema, dropped at the end: nothing is left in the app schema
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool, ['sat'])
  const fks = await pool.query(
    `select tc.table_name from information_schema.table_constraints tc
      where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = current_schema()
        and tc.table_name in ('sat_switch','sat_cursor','advisor_suggestion','advisor_daily','mr_review','wiki_index_state','wiki_unauthorised_write','doc_session')`,
  )
  assert.equal(fks.rowCount, 0, 'no SAT table has a foreign key (inv 1)')

  const savedSwitches = (
    await pool.query(
      `select service, manual_on, shed, shed_cause, shed_clear_since from sat_switch`,
    )
  ).rows
  const savedDaily = (await pool.query(`select count from advisor_daily where day = current_date`))
    .rows[0]?.count as number | undefined
  const tag = `sc-sat-${randomUUID().slice(0, 8)}`
  const cfg = { ...satConfigFromEnv({}), switchRefreshS: 0, shedRecoverAfterMin: 0 }
  const calls = {
    model: [] as Array<{ purpose: string; runId?: string }>,
    git: 0,
    ticket: 0,
    wiki: 0,
    comments: 0,
  }
  const gw: Pick<ModelGateway, 'call'> = {
    call: async (ctx, req) => {
      calls.model.push({
        purpose: req.purpose,
        runId: (ctx.attribution as { runId?: string }).runId,
      })
      const text =
        req.purpose === 'advisor'
          ? JSON.stringify({
              summary: 'The export fails for empty dates.',
              suggestions: [{ text: 'Add a null check', evidence: ['wiki:x'] }],
              openQuestions: [],
            })
          : JSON.stringify({
              summary: 'Small change.',
              findings: [{ path: 'a.ts', note: 'ok' }],
              risks: [],
            })
      return {
        ok: true,
        text,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        usageLogId: randomUUID(),
        cached: false,
      }
    },
  }
  const git = {
    readMr: async () => (
      calls.git++,
      {
        kind: 'content',
        value: {
          project: tag,
          iid: 1,
          title: 't',
          description: '',
          state: 'opened',
          draft: false,
          sourceBranch: 'f',
          targetBranch: 'main',
          headSha: 'h1',
          mergeCommitSha: null,
          detailedMergeStatus: null,
          hasConflicts: false,
          author: 'a',
          webUrl: '',
          updatedAt: '',
        },
        observedAt: '',
        fromCache: false,
      }
    ),
    listMrs: async () => ({ kind: 'content', value: [], observedAt: '', fromCache: false }),
    compare: async () => ({
      kind: 'content',
      value: {
        base: 'b',
        head: 'h1',
        files: [{ path: 'a.ts', status: 'modified', added: 1, removed: 0, patch: '+x' }],
        commits: [],
      },
      observedAt: '',
      fromCache: false,
    }),
    comment: async () => (
      calls.comments++,
      { kind: 'applied', value: { noteId: 7 }, confirmedByReadBack: false }
    ),
  } as unknown as GitHostPort
  const tickets = {
    readTicket: async (ref: string) => (
      calls.ticket++,
      {
        kind: 'content',
        value: {
          ref,
          source: 'internal',
          title: 'Export fails',
          description: 'empty dates',
          status: 'Open',
          ticketType: 'Bug',
          repo: 'r',
          project: 'p',
          line: '',
        },
        observedAt: '',
        fromCache: false,
      }
    ),
  } as unknown as TicketPort
  const wiki = {
    read: async () => (
      calls.wiki++,
      {
        kind: 'content',
        value: { page: 'w:p', title: 'p', content: 'x', format: 'markdown', revision: 'sha256:1' },
        observedAt: '',
        fromCache: false,
      }
    ),
    search: async () => ({ kind: 'content', value: [], observedAt: '', fromCache: false }),
  } as unknown as WikiPort

  const sw = new SatSwitches(pool, cfg)
  const src = new SourceHealth(null, 3)
  const advisor = new AdvisorService(pool, sw, src, gw, tickets, wiki, {
    ...cfg.advisor,
    dailyCap: 1000,
  })
  const mr = new MrReviewService(pool, sw, src, gw, git, cfg.mrReview)
  const wo = new WikiObserver(pool, sw, src, wiki, null)
  const docs = new DocSessionService(pool, sw, gw, wiki, null, null, null, cfg)
  const rec = new RecordingService(pool, sw, null)
  try {
    // ---- kill switches
    for (const s of SAT_SERVICES) await sw.set(s, false, 'user:selfcheck', 'selfcheck: off')
    assert.deepEqual(await advisor.investigate(`${tag}-T`, 'user:sc'), {
      kind: 'refused',
      why: 'switch-off',
    })
    assert.deepEqual(await mr.onHead(tag, 1, 'h1'), { status: 'refused', why: 'switch-off' })
    assert.equal(await wo.onEvent({ wiki: 'w', slug: 'p' }), 'refused')
    assert.deepEqual(await docs.start({ page: 'w:p', intent: 'x', by: 'user:sc' }), {
      kind: 'unavailable',
      why: 'switch-off',
    })
    assert.deepEqual(await rec.exportRun(randomUUID()), { kind: 'refused', why: 'switch-off' })
    assert.equal(await mr.sweep(), 0)
    assert.deepEqual(
      { ...calls },
      { model: [], git: 0, ticket: 0, wiki: 0, comments: 0 },
      'a closed switch reaches no port and no model',
    )
    // shed: refused as shed; a manual off still wins; shed clears after the recovery window (0 here)
    await sw.set('advisor', true, 'user:selfcheck', 'selfcheck: on')
    await sw.shed(true, 'waiting-set')
    assert.deepEqual(await advisor.investigate(`${tag}-T`, 'user:sc'), {
      kind: 'refused',
      why: 'shed',
    })
    assert.deepEqual(await mr.onHead(tag, 1, 'h1'), { status: 'refused', why: 'switch-off' })
    await sw.shed(false, 'waiting-set')
    for (const s of SAT_SERVICES) await sw.set(s, true, 'user:selfcheck', 'selfcheck: on')
    console.log('kill switches: ok')

    // ---- advisor: cap, investigation through MGW purpose advisor, accept with expect
    const capped = new AdvisorService(pool, sw, src, gw, tickets, wiki, {
      ...cfg.advisor,
      dailyCap: savedDaily ?? 0,
    })
    assert.deepEqual(await capped.investigate(`${tag}-T`, 'user:sc'), {
      kind: 'refused',
      why: 'daily-cap',
    })
    const q = await advisor.investigate(`${tag}-T`, 'user:sc')
    assert.equal(q.kind, 'queued')
    while (
      (
        await pool.query(
          `select 1 from advisor_suggestion where ticket_ref = $1 and state in ('queued','investigating')`,
          [`${tag}-T`],
        )
      ).rowCount
    ) {
      await advisor.step()
    }
    const s = (
      await pool.query(
        `select id, state, version, text from advisor_suggestion where ticket_ref = $1`,
        [`${tag}-T`],
      )
    ).rows[0]
    assert.equal(s.state, 'proposed', s.text)
    assert.equal(
      (await pool.query(`select 1 from advisor_amendment where ticket_ref = $1`, [`${tag}-T`]))
        .rowCount,
      0,
      'proposed is not an amendment',
    )
    assert.equal(await advisor.decide(s.id, 'accept', 'user:sc', s.version + 5), 'stale')
    assert.equal(await advisor.decide(s.id, 'accept', 'user:sc', s.version), 'ok')
    const am = await pool.query(
      `select text, accepted_by, accepted_at from advisor_amendment where ticket_ref = $1 order by accepted_at`,
      [`${tag}-T`],
    )
    assert.equal(am.rowCount, 1)
    assert.equal(am.rows[0].accepted_by, 'user:sc')
    console.log('advisor: ok')

    // ---- MR review: one review per head
    const r1 = await mr.onHead(tag, 1, 'h1')
    assert.equal(r1.status, 'posted', JSON.stringify(r1))
    assert.deepEqual(await mr.onHead(tag, 1, 'h1'), { status: 'refused', why: 'duplicate' })
    assert.equal(calls.comments, 1)
    assert.ok(
      calls.model.length >= 2 &&
        calls.model.every(
          (c) => ['advisor', 'mr-review'].includes(c.purpose) && c.runId === undefined,
        ),
    )
    console.log('mr-review: ok')

    // ---- doc session without a configured chain: unavailable (not-deployed), never a write
    const d = await docs.start({ page: 'w:p', intent: 'fix typo', by: 'user:sc' })
    assert.ok('id' in d)
    await pool.query(
      `update doc_session set created_at = created_at - interval '1 day' where id = $1`,
      [d.id],
    )
    while (
      (await pool.query(`select 1 from doc_session where id = $1 and ended_at is null`, [d.id]))
        .rowCount
    )
      await docs.step()
    const ds = (await pool.query(`select outcome, why from doc_session where id = $1`, [d.id]))
      .rows[0]
    assert.equal(ds.outcome, 'unavailable')
    assert.match(ds.why, /not-deployed/)
    await pool.query(`delete from doc_session where id = $1`, [d.id])
    // FIX-CORE 8i: recover never redrafts a `writing` session: confirmed write → written, unconfirmed → unavailable
    //   naming the page for a person; only `gating` goes back to drafting
    {
      const keys: string[] = []
      let applied = true
      const ph = {
        invokeEffector: async () => ({ kind: 'refused', message: 'unused' }),
        confirmEffect: async (_p: string, e: { idempotencyKey: string }) => (
          keys.push(e.idempotencyKey),
          applied ? { kind: 'applied', externalRef: 'rev-2' } : { kind: 'notApplied' }
        ),
      }
      const docs2 = new DocSessionService(pool, sw, gw, wiki, null, ph as never, null, cfg)
      ;(docs2 as unknown as { chain: () => Promise<unknown> }).chain = async () => ({
        gates: [],
        mode: 'stopAtFirstRed',
        station: 's',
        phase: 'p',
        effector: { plugin: 'x/effector/wiki' },
      })
      const mk = async (state: string) =>
        (
          await pool.query<{ id: string }>(
            `insert into doc_session (page, intent, by_principal, state, draft, base_revision, turns) values ('w:p', 'i', 'user:sc', $1, 'new text', 'sha256:1', 1) returning id`,
            [state],
          )
        ).rows[0].id
      const w1 = await mk('writing')
      const g = await mk('gating')
      await docs2.recover()
      const r1 = (await pool.query(`select state, outcome from doc_session where id = $1`, [w1]))
        .rows[0]
      assert.deepEqual(
        r1,
        { state: 'written', outcome: 'written' },
        'FIX-CORE 8i: confirmed write ends written',
      )
      assert.deepEqual(keys, [`doc-session:${w1}:1`], 'confirmed with the write key of that turn')
      assert.equal(
        (await pool.query(`select state from doc_session where id = $1`, [g])).rows[0].state,
        'drafting',
        'gating drafts again',
      )
      applied = false
      const w2 = await mk('writing')
      await docs2.recover()
      const r2 = (await pool.query(`select state, why from doc_session where id = $1`, [w2]))
        .rows[0]
      assert.equal(r2.state, 'unavailable')
      assert.match(r2.why, /check page w:p by hand/)
      await pool.query(`delete from doc_session where id = any($1::uuid[])`, [[w1, w2, g]])
    }
    console.log('doc-session: ok')
  } finally {
    for (const r of savedSwitches) {
      await pool.query(
        `update sat_switch set manual_on = $2, shed = $3, shed_cause = $4, shed_clear_since = $5 where service = $1`,
        [r.service, r.manual_on, r.shed, r.shed_cause, r.shed_clear_since],
      )
    }
    if (savedDaily === undefined)
      await pool.query(`delete from advisor_daily where day = current_date`)
    else
      await pool.query(`update advisor_daily set count = $1 where day = current_date`, [savedDaily])
    await pool.query(`delete from advisor_suggestion where ticket_ref like $1`, [`${tag}%`])
    await pool.query(`delete from mr_review where project = $1`, [tag])
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

main()
  .then(() => console.log('sat selfcheck: all checks passed'))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
