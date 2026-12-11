// STO selfcheck. Run from backend/ with required env/DB: set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/edges/sto/sto.selfcheck.ts
// Uses a scratch artifact root under the OS temp dir and removes its rows at the end.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell'
import { ArtifactStore } from './artifact.store'
import { isCredentialShaped } from './credential-filter'
import { LedgerStore, LedgerWriterRefused } from './ledger.store'
import { Retention } from './retention'
import '../../engine/shell/engine-common.schema'
import './sto.schema'

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')

async function main(): Promise<void> {
  const schema = `sc_sto_${randomUUID().slice(0, 8)}` // throwaway schema, dropped at the end
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool, ['sto', 'eng'])
  const root = await mkdtemp(join(tmpdir(), 'sto-selfcheck-'))
  const store = new ArtifactStore(pool, root)
  const ledgers = new LedgerStore(pool)
  const alerts: string[] = []
  const retention = new Retention(
    pool,
    store,
    {
      raise: async (s, c) => (alerts.push(`${s}:${c}`), { alertId: '', opened: true }),
      recover: async () => ({ closed: false }),
      reportDisk: () => undefined,
    },
    { ssdPath: root },
  )
  const runId = randomUUID()
  const attemptId = `sc-${randomUUID().slice(0, 8)}`
  const ticket = `SC-${randomUUID()}`
  const ledger = `sc-ledger-${randomUUID().slice(0, 8)}`
  const put = (
    name: string,
    cls: Parameters<ArtifactStore['put']>[0]['class'],
    body: string,
    extra = {},
  ) =>
    store.put({
      attemptId,
      phase: 'p1',
      name,
      class: cls,
      runId,
      body: Buffer.from(body),
      ...extra,
    })
  try {
    // inv 3: credential-shaped names refused at any depth, nothing written.
    for (const n of ['auth.json', 'my-credentials.txt', '.netrc', '.env.local', 'KEY.PEM']) {
      assert.deepEqual(await put(n, 'deliverable', 'x'), {
        kind: 'refused',
        reason: 'credential-shaped',
        name: n,
      })
      assert.ok(isCredentialShaped(`a/b/c/${n}`), n)
    }
    assert.ok(!isCredentialShaped('a/b/environment.md'))

    // put: hash check, idempotent retry, first result wins.
    const d = await put('spec.md', 'deliverable', 'hello', {
      expectedHash: sha('hello'),
      station: 'st-x',
      type: 't@1',
      ticketRef: ticket,
    })
    assert.equal(d.kind, 'stored')
    if (d.kind !== 'stored') return
    assert.equal(
      (await put('bad.md', 'deliverable', 'hello', { expectedHash: sha('other') })).kind,
      'failed',
    )
    const again = await put('spec.md', 'deliverable', 'hello')
    assert.equal(again.kind === 'stored' && again.ref.id, d.ref.id)
    assert.equal((await put('result.json', 'result', '{"a":1}')).kind, 'stored')
    const r2 = await put('result.json', 'result', '{"a":2}')
    assert.equal(r2.kind === 'failed' && r2.reason, 'core/store:hash-mismatch')
    const got = await store.get(d.ref.id)
    assert.equal(got.kind, 'content')
    if (got.kind === 'content') got.stream.destroy()

    // accepted(): needs the accept's deliverable ref.
    const view = store.artifactReadView(runId)
    assert.deepEqual(await view.accepted({ station: 'st-x', type: 't@1' }), {
      kind: 'absent',
      why: 'not-produced',
    })
    await store.addRef(d.ref.id, { kind: 'deliverable', id: 'visit-1' })
    const acc = await view.accepted({ station: 'st-x', type: 't@1' })
    assert.equal(acc.kind === 'content' && acc.ref.id, d.ref.id)
    // readBody (P1-EXT-PORTS addendum): the accepted body, hash-checked, scoped to the Run.
    assert.deepEqual(await view.readBody({ id: d.ref.id, hash: d.ref.hash }), {
      kind: 'content',
      value: 'hello',
    })
    assert.equal((await view.readBody({ id: d.ref.id, hash: 'wrong' })).kind, 'failed')
    assert.deepEqual(
      await store.artifactReadView(randomUUID()).readBody({ id: d.ref.id, hash: d.ref.hash }),
      { kind: 'absent', why: 'not-produced' },
    )

    // export: bundle / checkpoint never exported (Q-028).
    await put('session.jsonl', 'transcript', 'line')
    await put('ck.bundle', 'checkpoint', 'ck', {
      unit: 'u1',
      meta: { bundleRef: 'b1', head: 'abc', commits: 2 },
    })
    const ex = await store.export({
      attemptId,
      classes: ['transcript', 'checkpoint', 'deliverable'],
    })
    assert.deepEqual(ex.excluded, ['ck.bundle'])
    const exp = await store.get(ex.bundleId)
    assert.equal(exp.kind, 'content')
    if (exp.kind === 'content') {
      exp.stream.destroy()
      const listing = execFileSync('tar', ['--zstd', '-tf', join(root, exp.ref.path)]).toString()
      assert.match(listing, /session\.jsonl/)
      assert.doesNotMatch(listing, /ck\.bundle/)
    }
    const ck = await store.latestCheckpoint(runId, 'u1')
    assert.deepEqual({ b: ck?.bundleRef, h: ck?.head, c: ck?.commits }, { b: 'b1', h: 'abc', c: 2 })

    // readFiles over a real git bundle: globs, credential names never read.
    const repo = await mkdtemp(join(tmpdir(), 'sto-repo-'))
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=sc', '-c', 'user.email=sc@x', ...a], { cwd: repo })
    git('init', '-q', '-b', 'main')
    await mkdir(join(repo, 'src'))
    await writeFile(join(repo, 'README.md'), '# r')
    await writeFile(join(repo, 'src', 'x.ts'), 'export const x = 1')
    await writeFile(join(repo, 'src', '.env'), 'SECRET=1')
    git('add', '-A')
    git('commit', '-qm', 'c')
    git('bundle', 'create', join(repo, 'r.bundle'), '--all')
    const bundleBody = execFileSync('cat', [join(repo, 'r.bundle')])
    const b = await store.put({
      attemptId,
      phase: 'p1',
      name: 'unit.bundle',
      class: 'bundle',
      runId,
      body: bundleBody,
    })
    assert.equal(b.kind, 'stored')
    if (b.kind === 'stored') {
      const files = await store.readFiles(b.ref.id, ['**/*.ts', '*.md', 'src/.env'], 1_000_000)
      assert.equal(files.kind, 'content')
      if (files.kind === 'content')
        assert.deepEqual(files.files.map((f) => f.path).sort(), ['README.md', 'src/x.ts'])
      const cut = await store.readFiles(b.ref.id, ['**'], 5)
      assert.ok(cut.kind === 'content' && cut.cut)
    }
    await rm(repo, { recursive: true, force: true })

    // inv 1: a referenced Artifact survives 2x its TTL; dropping the ref makes it reclaimable.
    await pool.query(`update artifact set ttl_from = now() - interval '61 days' where id = $1`, [
      d.ref.id,
    ])
    await store.addRef(d.ref.id, { kind: 'hold-evidence', id: 'h1' })
    await retention.reclaimTick()
    assert.equal((await store.get(d.ref.id)).kind, 'content')
    await store.dropRef(d.ref.id, { kind: 'hold-evidence', id: 'h1' })
    await store.dropRef(d.ref.id, { kind: 'deliverable', id: 'visit-1' })
    const rep = await retention.reclaimTick()
    assert.ok((rep.artifacts.artifacts ?? 0) >= 1)
    assert.deepEqual(await store.get(d.ref.id), { kind: 'absent', why: 'reclaimed' })
    assert.ok(!existsSync(join(root, d.ref.path)))
    await assert.rejects(store.addRef(d.ref.id, { kind: 'verdict', id: 'v' }))

    // a lost file reads as absent: lost.
    const lostOne = await put('lost.md', 'deliverable', 'gone')
    if (lostOne.kind === 'stored') {
      await unlink(join(root, lostOne.ref.path))
      assert.deepEqual(await store.get(lostOne.ref.id), { kind: 'absent', why: 'lost' })
    }

    // crash leftovers in tmp/ older than 1 h are swept.
    const stale = join(root, 'tmp', 'crashed-upload')
    await writeFile(stale, 'x')
    const old = new Date(Date.now() - 2 * 3600_000)
    await utimes(stale, old, old)
    await retention.reclaimTick()
    assert.ok(!existsSync(stale))

    // Ledger contract (E3, K-237, K-374).
    const tx = await pool.connect()
    try {
      await tx.query('begin')
      const w = {
        ledger,
        key: 'k1',
        payload: { a: 1 },
        schemaVersion: 1,
        writerStation: 'st-x',
        writers: ['st-x'],
        effectIdemKey: 'i1',
        runId,
        ticketRef: ticket,
      }
      assert.deepEqual(await ledgers.writeLedger(tx, { ...w, expect: 'absent' }), {
        outcome: 'written',
        version: 1,
      })
      const mm = await ledgers.writeLedger(tx, { ...w, expect: 'absent' })
      assert.ok(mm.outcome === 'version-mismatch' && mm.current?.version === 1)
      assert.deepEqual(await ledgers.writeLedger(tx, { ...w, expect: 1, payload: { a: 2 } }), {
        outcome: 'written',
        version: 2,
      })
      await assert.rejects(
        ledgers.writeLedger(tx, { ...w, expect: 2, writerStation: 'st-y' }),
        LedgerWriterRefused,
      )
      assert.equal(
        await ledgers.editLedger(tx, {
          ledger,
          key: 'k1',
          action: 'clear',
          expect: 2,
          decisionRecordId: 'd1',
        }),
        'written',
      )
      assert.equal(
        await ledgers.editLedger(tx, {
          ledger,
          key: 'k1',
          action: 'clear',
          expect: 2,
          decisionRecordId: 'd1',
        }),
        'version-mismatch',
      )
      assert.equal(
        await ledgers.editLedger(tx, {
          ledger,
          key: 'k1',
          action: 'reopen',
          expect: 3,
          decisionRecordId: 'd2',
        }),
        'written',
      )

      // PendingItem: open -> acting -> open (evidence) -> settled; non-open actions are mismatches.
      const { id } = await ledgers.createPendingItem(tx, {
        station: 'st-x',
        from: { gate: 'g' },
        findings: [],
        actions: ['accept', 'dismiss'],
        runId,
        ticketRef: ticket,
      })
      assert.equal(
        await ledgers.actOnPendingItem(tx, { id, action: 'accept', expect: 1, externalActs: true }),
        'acting',
      )
      assert.equal(
        await ledgers.actOnPendingItem(tx, { id, action: 'accept', expect: 2, externalActs: true }),
        'version-mismatch',
      )
      await ledgers.reopenPendingItem(tx, id, { effect: 'post-comment', failureReason: 'x' })
      assert.equal(
        await ledgers.actOnPendingItem(tx, {
          id,
          action: 'dismiss',
          expect: 3,
          externalActs: false,
        }),
        'settled',
      )
      await assert.rejects(ledgers.settlePendingItem(tx, id))
      await tx.query('commit')
    } catch (err) {
      await tx.query('rollback')
      throw err
    } finally {
      tx.release()
    }
    const read = await ledgers.read(ledger)
    assert.ok(
      read.kind === 'content' && read.entries[0].version === 4 && read.entries[0].state === 'open',
    )

    // Erasure (inv 8): nothing of the ticket left, the record holds only its hash; idempotent.
    await put('ticket.md', 'deliverable', 'ticket content', { ticketRef: ticket })
    const er = await retention.erase(ticket, 'admin')
    const again2 = await retention.erase(ticket, 'admin')
    assert.equal(again2.id, er.id)
    for (const t of ['artifact', 'ledger_entry', 'pending_item']) {
      const { rows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from ${t} where ticket_ref = $1`,
        [ticket],
      )
      assert.equal(rows[0].n, 0, t)
    }
    const rec = await pool.query(`select * from erasure_record where id = $1`, [er.id])
    assert.ok(!JSON.stringify(rec.rows[0]).includes(ticket))

    // FF-25 (STO part): every STO data class has a policy and a target.
    const { rows: missing } = await pool.query<{ data_class: string }>(
      `select p.data_class from retention_policy p where p.anchor not in ('computed','file-time')
          and p.data_class in ('transcripts','checkpoints','artifacts','recordings','ledgers','pending-items')
          and not exists (select 1 from retention_target t where t.data_class = p.data_class)`,
    )
    assert.deepEqual(missing, [])

    // Disk pressure: a sample, and the view ENG reads.
    const s = await retention.sampleDisk()
    const { rows: dp } = await pool.query<{ level: string }>(`select level from sto_disk_pressure`)
    assert.equal(dp[0].level, s.level)
    console.log('STO selfcheck OK')
  } finally {
    await pool.query(`delete from artifact where run_id = $1`, [runId])
    await pool.query(`delete from ledger_entry where ledger = $1`, [ledger])
    await pool.query(`delete from pending_item where run_id = $1`, [runId])
    await pool.query(`delete from erasure_record where ticket_hash = $1`, [sha(ticket)])
    await rm(root, { recursive: true, force: true })
    await pool.query(`drop schema if exists "${schema}" cascade`)
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
