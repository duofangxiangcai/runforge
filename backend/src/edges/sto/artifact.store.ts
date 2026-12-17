import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Pool } from 'pg'
import { noRepoPrograms, runGitProcess } from '../../core/kb/write/git-run'
import { errorMessage } from '../../core/util/error-message'
import { isCredentialShaped } from './credential-filter'
import { assertFreeSpace, mapEnospc, StorageFullError } from './storage-full'
import { globToRegExp } from '../../core/util/glob'
import type { Queryable } from '../../engine/shell'

// STO artifact store (STO §2, §3, §7). Copied from the old harness/artifact store and reshaped:
// rows in Postgres (`artifact`, `artifact_ref`) are the truth, files live under
// <root>/a/<attemptId>/<phase>/<name>, every write lands in <root>/tmp/<uuid> first and is renamed.

export type ArtifactClass =
  | 'deliverable'
  | 'bundle'
  | 'checkpoint'
  | 'transcript'
  | 'result'
  | 'log-tail'
  | 'recording'
export const ARTIFACT_CLASSES: readonly ArtifactClass[] = [
  'deliverable',
  'bundle',
  'checkpoint',
  'transcript',
  'result',
  'log-tail',
  'recording',
]
export interface ArtifactRef {
  id: string
  hash: string
  size: number
  path: string
  class: ArtifactClass
}
export type StoFailureReason =
  | 'core/store:quota-full'
  | 'core/store:io'
  | 'core/store:hash-mismatch'
  | 'core/store:disk-pressure'
  | 'core/store:artifact-lost'
export type PutResult =
  | { kind: 'stored'; ref: ArtifactRef }
  | { kind: 'refused'; reason: 'credential-shaped'; name: string }
  | { kind: 'failed'; reason: StoFailureReason; error: string }
export interface RefHolder {
  kind:
    | 'hold-evidence'
    | 'ledger-entry'
    | 'recording'
    | 'deliverable'
    | 'verdict'
    | 'plan'
    | 'action-record'
  id: string
}
export type Absent = { kind: 'absent'; why: 'reclaimed' | 'erased' | 'lost' }

export interface PutRequest {
  attemptId: string
  phase: string
  name: string
  class: ArtifactClass
  runId: string
  body: Readable | ReadableStream<Uint8Array> | Uint8Array
  expectedHash?: string
  ticketRef?: string
  unit?: string // checkpoints: the Unit they belong to (latestCheckpoint)
  station?: string // deliverables: the producing station (ArtifactRead.accepted)
  type?: string // deliverables: the Artifact type
  meta?: Record<string, unknown> // checkpoints: { bundleRef, head, commits }
  contentLength?: number // announced size, checked against free space before the first byte
}

export interface ArtifactRead {
  accepted(sel: {
    station: string
    type: string
  }): Promise<
    | { kind: 'content'; ref: ArtifactRef; inheritedFrom?: { runId: string }; group?: string }
    | { kind: 'absent'; why: 'not-produced' | 'reclaimed' | 'erased' | 'lost' }
    | { kind: 'failed'; reason: StoFailureReason; error: string }
  >
  // The body of an Artifact `accepted` returned (this Run's or its plan lead's), JSON-parsed when it
  // is JSON, else the text. Hash-checked against the ref; over MAX_BODY_BYTES = failed.
  readBody(ref: {
    id: string
    hash: string
  }): Promise<
    | { kind: 'content'; value: unknown }
    | { kind: 'absent'; why: 'not-produced' | 'reclaimed' | 'erased' | 'lost' }
    | { kind: 'failed'; reason: StoFailureReason; evidence: { error: string } }
  >
}

export const MAX_BODY_BYTES = 16 * 1024 * 1024

export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024
// `@` is legal in a type id's version suffix (e.g. `pkd.mr@1.json`): output Artifacts are named
// `<type>.json`, so the segment charset has to admit it.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,199}$/
// Plan-bundle types the PKD Source slices to the member's group (STO §2 ArtifactRead).
const GROUP_SLICED_TYPES = new Set(['pkd.plan-bundle@1', 'pkd.contract@1', 'pkd.unit-list@1'])
const run = promisify(execFile)

interface ArtifactRow {
  id: string
  sha256: string
  size: string
  path: string
  class: ArtifactClass
  state: 'stored' | 'reclaimed' | 'erased' | 'lost'
  meta: Record<string, unknown>
}

const toRef = (r: ArtifactRow): ArtifactRef => ({
  id: r.id,
  hash: r.sha256,
  size: Number(r.size),
  path: r.path,
  class: r.class,
})

export class ArtifactStore {
  constructor(
    private readonly pool: Pool,
    readonly root: string,
    private readonly maxBytes: number = MAX_ARTIFACT_BYTES,
  ) {}

  /** Uploads that did not land, by reason (STO §10 wb_upload_refused_total); since process start. */
  readonly refusedTotal = new Map<string, number>()

  /** Stores one Artifact (STO §7 put). `result` is accepted even under disk pressure. */
  async put(req: PutRequest): Promise<PutResult> {
    const res = await this.putInner(req)
    if (res.kind !== 'stored') {
      const why = res.reason
      this.refusedTotal.set(why, (this.refusedTotal.get(why) ?? 0) + 1)
    }
    return res
  }

  private async putInner(req: PutRequest): Promise<PutResult> {
    if (isCredentialShaped(req.name))
      return { kind: 'refused', reason: 'credential-shaped', name: req.name }
    for (const seg of [req.attemptId, req.phase, req.name]) {
      if (!SEGMENT.test(seg))
        return {
          kind: 'failed',
          reason: 'core/store:io',
          error: `unsafe path segment ${JSON.stringify(seg)}`,
        }
    }
    if (req.class !== 'result' && (await this.pressureLevel()) === 'alert') {
      return {
        kind: 'failed',
        reason: 'core/store:disk-pressure',
        error: 'disk pressure at alert level',
      }
    }
    const rel = join('a', req.attemptId, req.phase, req.name)
    let tmp: string | null = null
    try {
      const { hash, size, path } = await this.land(req.body, req.contentLength ?? 0)
      tmp = path
      if (req.expectedHash && req.expectedHash.toLowerCase() !== hash) {
        return {
          kind: 'failed',
          reason: 'core/store:hash-mismatch',
          error: `expected ${req.expectedHash}, got ${hash}`,
        }
      }
      // by (attempt, phase, name), not by path: an overwritten Artifact lives at a versioned path (below)
      const existing = await this.pool.query<ArtifactRow>(
        `select id, sha256, size, path, class, state, meta from artifact
          where attempt_id = $1 and phase = $2 and name = $3 and state = 'stored'`,
        [req.attemptId, req.phase, req.name],
      )
      const prev = existing.rows[0]
      if (prev && prev.sha256 === hash) return { kind: 'stored', ref: toRef(prev) } // a retried upload
      // The result is the completion signal: first result wins (old store's rule).
      if (prev && req.class === 'result') {
        return {
          kind: 'failed',
          reason: 'core/store:hash-mismatch',
          error: 'a different result is already stored',
        }
      }
      // An overwrite never replaces the file a stored row points at: the new body lands at a versioned path and the row
      // moves to it in one UPDATE, then the old file goes. A crash at any point leaves the row and its file in step
      // (at worst a stray file), never a row whose sha256 describes other bytes.
      const target = prev ? `${rel}.${hash.slice(0, 16)}` : rel
      await mkdir(join(this.root, 'a', req.attemptId, req.phase), { recursive: true })
      await rename(path, join(this.root, target))
      tmp = null
      await fsyncDir(join(this.root, 'a', req.attemptId, req.phase))
      const ttlFromNow = req.class === 'checkpoint' || req.class === 'recording'
      const { rows } = prev
        ? await this.pool.query<ArtifactRow>(
            `update artifact set sha256 = $2, size = $3, meta = $4, created_at = now(), path = $6,
                    ttl_from = case when $5 then now() else ttl_from end
              where id = $1 returning id, sha256, size, path, class, state, meta`,
            [prev.id, hash, size, JSON.stringify(req.meta ?? {}), ttlFromNow, target],
          )
        : await this.pool.query<ArtifactRow>(
            `insert into artifact (attempt_id, run_id, ticket_ref, phase, name, class, path, sha256, size, state,
                                   unit, station, type, meta, ttl_from)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'stored', $10, $11, $12, $13, case when $14 then now() end)
             returning id, sha256, size, path, class, state, meta`,
            [
              req.attemptId,
              req.runId,
              req.ticketRef ?? null,
              req.phase,
              req.name,
              req.class,
              rel,
              hash,
              size,
              req.unit ?? null,
              req.station ?? null,
              req.type ?? null,
              JSON.stringify(req.meta ?? {}),
              ttlFromNow,
            ],
          )
      if (prev && prev.path !== target) await rm(join(this.root, prev.path), { force: true })
      return { kind: 'stored', ref: toRef(rows[0]) }
    } catch (err) {
      if (err instanceof StorageFullError)
        return { kind: 'failed', reason: 'core/store:quota-full', error: err.message }
      return { kind: 'failed', reason: 'core/store:io', error: errorMessage(err) }
    } finally {
      if (tmp) await rm(tmp, { force: true })
    }
  }

  // Streams the body into tmp/<uuid> with a running sha256 and the size cap; fsyncs the file.
  private async land(
    body: PutRequest['body'],
    announced: number,
  ): Promise<{ hash: string; size: number; path: string }> {
    const dir = join(this.root, 'tmp')
    await mkdir(dir, { recursive: true })
    const src =
      body instanceof Uint8Array
        ? Readable.from([body])
        : body instanceof Readable
          ? body
          : Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
    await assertFreeSpace(dir, {
      headers: { 'content-length': String(announced) },
    } as unknown as Readable)
    const path = join(dir, randomUUID())
    const hasher = createHash('sha256')
    let size = 0
    const max = this.maxBytes
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length
        if (size > max) return cb(new Error(`artifact exceeds ${max} bytes`))
        hasher.update(chunk)
        cb(null, chunk)
      },
    })
    try {
      await pipeline(src, meter, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
      const fh = await open(path, 'r')
      await fh.sync().finally(() => fh.close())
    } catch (err) {
      await rm(path, { force: true })
      throw mapEnospc(err)
    }
    return { hash: hasher.digest('hex'), size, path }
  }

  private async pressureLevel(): Promise<string> {
    const { rows } = await this.pool.query<{ level: string }>(`select level from sto_disk_pressure`)
    return rows[0]?.level ?? 'ok'
  }

  async get(
    id: string,
  ): Promise<
    | { kind: 'content'; stream: Readable; ref: ArtifactRef }
    | Absent
    | { kind: 'failed'; reason: StoFailureReason; error: string }
  > {
    try {
      const { rows } = await this.pool.query<ArtifactRow>(
        `select id, sha256, size, path, class, state, meta from artifact where id = $1`,
        [id],
      )
      const r = rows[0]
      if (!r) return { kind: 'absent', why: 'lost' }
      if (r.state !== 'stored') return { kind: 'absent', why: r.state }
      const file = join(this.root, r.path)
      try {
        await stat(file)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        await this.pool.query(
          `update artifact set state = 'lost' where id = $1 and state = 'stored'`,
          [id],
        )
        return { kind: 'absent', why: 'lost' }
      }
      return { kind: 'content', stream: createReadStream(file), ref: toRef(r) }
    } catch (err) {
      return { kind: 'failed', reason: 'core/store:io', error: errorMessage(err) }
    }
  }

  /** Export bundle (tar.zst). Never exports bundle/checkpoint (git content, Q-028) nor credential-shaped names. */
  async export(sel: {
    attemptId: string
    classes: ArtifactClass[]
  }): Promise<{ bundleId: string; excluded: string[] }> {
    const { rows } = await this.pool.query<{
      id: string
      name: string
      class: ArtifactClass
      path: string
      run_id: string
      ticket_ref: string | null
    }>(
      `select id, name, class, path, run_id, ticket_ref from artifact
        where attempt_id = $1 and state = 'stored' and class = any($2) order by created_at`,
      [sel.attemptId, sel.classes],
    )
    const excluded: Array<{ name: string; reason: string }> = []
    const included: string[] = []
    for (const r of rows) {
      if (r.class === 'bundle' || r.class === 'checkpoint')
        excluded.push({ name: r.name, reason: 'git-content' })
      else if (isCredentialShaped(r.name))
        excluded.push({ name: r.name, reason: 'credential-shaped' })
      else included.push(r.path)
    }
    const scratch = await mkdtemp(join(this.root, 'tmp', 'export-'))
    try {
      await writeFile(
        join(scratch, 'export-manifest.json'),
        JSON.stringify({ attemptId: sel.attemptId, included, excluded }, null, 2),
      )
      const bundleName = `${randomUUID()}.tar.zst`
      await mkdir(join(this.root, 'exports'), { recursive: true })
      const out = join(scratch, bundleName)
      await run(
        'tar',
        ['--zstd', '-cf', out, '-C', scratch, 'export-manifest.json', '-C', this.root, ...included],
        {
          timeout: 300_000,
        },
      )
      const first = rows[0]
      const put = await this.put({
        attemptId: sel.attemptId,
        phase: 'export',
        name: bundleName,
        class: 'bundle',
        runId: first?.run_id ?? (await this.runOfAttempt(sel.attemptId)),
        ticketRef: first?.ticket_ref ?? undefined,
        body: createReadStream(out),
      })
      if (put.kind !== 'stored') throw new Error(`export bundle not stored: ${put.kind}`)
      return { bundleId: put.ref.id, excluded: excluded.map((e) => e.name) }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  private async runOfAttempt(attemptId: string): Promise<string> {
    const { rows } = await this.pool.query<{ run_id: string }>(
      `select run_id from artifact where attempt_id = $1 limit 1`,
      [attemptId],
    )
    if (!rows[0]) throw new Error(`no artifacts for attempt ${attemptId}`)
    return rows[0].run_id
  }

  /** VEX resume: newest checkpoint of the Unit, with the Unit-branch bundle it carries (fix-2 I-15). */
  async latestCheckpoint(
    runId: string,
    unit: string,
  ): Promise<{
    ref: ArtifactRef
    bundleRef: string | null
    head: string | null
    commits: number
  } | null> {
    const { rows } = await this.pool.query<ArtifactRow>(
      `select id, sha256, size, path, class, state, meta from artifact
        where run_id = $1 and unit = $2 and class = 'checkpoint' and state = 'stored'
        order by created_at desc limit 1`,
      [runId, unit],
    )
    const r = rows[0]
    if (!r) return null
    return {
      ref: toRef(r),
      bundleRef: typeof r.meta.bundleRef === 'string' ? r.meta.bundleRef : null,
      head: typeof r.meta.head === 'string' ? r.meta.head : null,
      commits: typeof r.meta.commits === 'number' ? r.meta.commits : 0,
    }
  }

  /** JDG Deliverable reads: files of a git bundle Artifact matching `globs`, at most `maxBytes` in total. */
  async readFiles(
    bundleRef: string,
    globs: string[],
    maxBytes: number,
  ): Promise<
    | { kind: 'content'; files: { path: string; content: string }[]; cut: boolean }
    | { kind: 'absent' | 'failed'; reason?: StoFailureReason }
  > {
    const got = await this.get(bundleRef)
    if (got.kind === 'absent')
      return { kind: 'absent', reason: got.why === 'lost' ? 'core/store:artifact-lost' : undefined }
    if (got.kind === 'failed') return { kind: 'failed', reason: got.reason }
    got.stream.destroy()
    const bundle = join(this.root, got.ref.path)
    const scratch = await mkdtemp(join(this.root, 'tmp', 'read-'))
    try {
      const git = (args: string[], cwd: string) => runGitProcess(noRepoPrograms(args), { cwd })
      const heads = (await git(['bundle', 'list-heads', bundle], scratch))
        .trim()
        .split('\n')
        .filter(Boolean)
      const head = heads.find((l) => l.endsWith(' HEAD')) ?? heads[0]
      if (!head) return { kind: 'content', files: [], cut: false }
      const sha = head.split(' ')[0]
      await git(['clone', '--quiet', '--bare', bundle, 'repo'], scratch)
      const repo = join(scratch, 'repo')
      const paths = (await git(['ls-tree', '-r', '-z', '--name-only', sha], repo))
        .split('\0')
        .filter(Boolean)
      const res = globs.map((g) => globToRegExp(g))
      const files: { path: string; content: string }[] = []
      let used = 0
      let cut = false
      for (const p of paths) {
        if (!res.some((r) => r.test(p)) || isCredentialShaped(p)) continue
        const content = await git(['cat-file', 'blob', `${sha}:${p}`], repo)
        const bytes = Buffer.byteLength(content)
        if (used + bytes > maxBytes) {
          cut = true
          break
        }
        used += bytes
        files.push({ path: p, content })
      }
      return { kind: 'content', files, cut }
    } catch {
      return { kind: 'failed', reason: 'core/store:io' }
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  /** Idempotent by (artifact, holder). FOR SHARE waits out a reclaim batch that holds the row (K-095). */
  async addRef(artifactId: string, holder: RefHolder, tx?: Queryable): Promise<void> {
    const db = tx ?? this.pool
    const { rows } = await db.query<{ state: string }>(
      `select state from artifact where id = $1 for share`,
      [artifactId],
    )
    if (rows[0]?.state !== 'stored')
      throw new Error(
        `artifact ${artifactId} is ${rows[0]?.state ?? 'unknown'}, cannot be referenced`,
      )
    await db.query(
      `insert into artifact_ref (artifact_id, holder_kind, holder_id) values ($1, $2, $3) on conflict do nothing`,
      [artifactId, holder.kind, holder.id],
    )
  }

  async dropRef(artifactId: string, holder: RefHolder, tx?: Queryable): Promise<void> {
    await (tx ?? this.pool).query(
      `delete from artifact_ref where artifact_id = $1 and holder_kind = $2 and holder_id = $3`,
      [artifactId, holder.kind, holder.id],
    )
  }

  /** ENG, in the move that ends the Run: starts the run-end TTL clocks. */
  async markRunEnded(runId: string, endedAt: string, tx: Queryable): Promise<void> {
    await tx.query(
      `update artifact set ttl_from = $2 where run_id = $1 and ttl_from is null and class not in ('checkpoint','recording')`,
      [runId, endedAt],
    )
  }

  /** Read view handed to Sources through PH CallerViews (PH §13). Read-only, takes no refs. */
  artifactReadView(runId: string): ArtifactRead {
    return {
      accepted: async ({ station, type }) => {
        try {
          const own = await this.acceptedOf(runId, station, type)
          if (own) return own
          // Plan member without its own accepted Visit: resolve on the lead (ENG §8.4 plan/plan_member).
          const { rows: hasPlan } = await this.pool.query<{ v: string | null }>(
            `select to_regclass('plan_member')::text as v`,
          )
          if (hasPlan[0].v) {
            const { rows } = await this.pool.query<{ lead_run_id: string; group_id: string }>(
              `select p.lead_run_id, m.group_id from plan_member m join plan p on p.id = m.plan_id
                where m.run_id = $1 and p.lead_run_id <> $1 limit 1`,
              [runId],
            )
            const lead = rows[0]
            if (lead) {
              const inherited = await this.acceptedOf(lead.lead_run_id, station, type)
              if (inherited?.kind === 'content') {
                return {
                  ...inherited,
                  inheritedFrom: { runId: lead.lead_run_id },
                  ...(GROUP_SLICED_TYPES.has(type) ? { group: lead.group_id } : {}),
                }
              }
              if (inherited) return inherited
            }
          }
          return { kind: 'absent', why: 'not-produced' }
        } catch (err) {
          return { kind: 'failed', reason: 'core/store:io', error: errorMessage(err) }
        }
      },
      readBody: async (ref) => {
        try {
          const { rows } = await this.pool.query<{ ok: boolean }>(
            `select true as ok from artifact a where a.id = $1 and (a.run_id = $2 or (to_regclass('plan_member') is not null
               and a.run_id in (select p.lead_run_id from plan_member m join plan p on p.id = m.plan_id where m.run_id = $2)))`,
            [ref.id, runId],
          )
          if (!rows[0]) return { kind: 'absent', why: 'not-produced' }
          const got = await this.get(ref.id)
          if (got.kind === 'absent') return got
          if (got.kind === 'failed')
            return { kind: 'failed', reason: got.reason, evidence: { error: got.error } }
          if (got.ref.hash !== ref.hash) {
            got.stream.destroy()
            return {
              kind: 'failed',
              reason: 'core/store:io',
              evidence: { error: `artifact ${ref.id} hash differs from the ref` },
            }
          }
          if (got.ref.size > MAX_BODY_BYTES) {
            got.stream.destroy()
            return {
              kind: 'failed',
              reason: 'core/store:io',
              evidence: {
                error: `artifact ${ref.id} is ${got.ref.size} bytes, over ${MAX_BODY_BYTES}`,
              },
            }
          }
          const chunks: Buffer[] = []
          for await (const c of got.stream) chunks.push(c as Buffer)
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            return { kind: 'content', value: JSON.parse(text) as unknown }
          } catch {
            return { kind: 'content', value: text }
          }
        } catch (err) {
          return { kind: 'failed', reason: 'core/store:io', evidence: { error: errorMessage(err) } }
        }
      },
    }
  }

  // The accepted Artifact = newest deliverable of (run, station, type) that the accept took a
  // `deliverable` ref on (VEX), or a person's revision held by its action record (putRevision).
  private async acceptedOf(
    runId: string,
    station: string,
    type: string,
  ): Promise<{ kind: 'content'; ref: ArtifactRef } | Absent | null> {
    const { rows } = await this.pool.query<ArtifactRow>(
      `select a.id, a.sha256, a.size, a.path, a.class, a.state, a.meta from artifact a
        where a.run_id = $1 and a.station = $2 and a.type = $3 and a.class = 'deliverable'
          and (a.state <> 'stored' or exists (select 1 from artifact_ref r where r.artifact_id = a.id
                                               and r.holder_kind in ('deliverable','action-record')))
        order by a.created_at desc limit 1`,
      [runId, station, type],
    )
    const r = rows[0]
    if (!r) return null
    if (r.state !== 'stored') return { kind: 'absent', why: r.state }
    return { kind: 'content', ref: toRef(r) }
  }

  /** HumanEdits (fix-3, HAC interrupt.reviseUpstream): a person's new version of an upstream Artifact. */
  async putRevision(
    tx: Queryable,
    r: {
      runId: string
      station: string
      type: string
      content: Uint8Array
      actionRecordId: string
    },
  ): Promise<ArtifactRef> {
    // ponytail: the file lands before the caller's tx commits; a rolled-back tx leaves an orphan file
    // under a/human/, never a row. Sweep a/human/ against artifact.path if that ever matters.
    const id = randomUUID()
    const name = `${id}`
    const { hash, size, path } = await this.land(r.content, r.content.byteLength)
    const rel = join('a', 'human', r.runId, name)
    await mkdir(join(this.root, 'a', 'human', r.runId), { recursive: true })
    await rename(path, join(this.root, rel))
    const { rows } = await tx.query<ArtifactRow>(
      `insert into artifact (id, attempt_id, run_id, phase, name, class, path, sha256, size, state, station, type, meta)
       values ($1, null, $2, 'revision', $3, 'deliverable', $4, $5, $6, 'stored', $7, $8, '{"origin":"human"}')
       returning id, sha256, size, path, class, state, meta`,
      [id, r.runId, name, rel, hash, size, r.station, r.type],
    )
    await tx.query(
      `insert into artifact_ref (artifact_id, holder_kind, holder_id) values ($1, 'action-record', $2)`,
      [id, r.actionRecordId],
    )
    return toRef(rows[0])
  }

  /** Removes the file of a reclaimed / erased Artifact; a missing file is already gone. */
  async unlinkFile(rel: string): Promise<void> {
    await unlink(join(this.root, rel)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
  }
}

async function fsyncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r')
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}
