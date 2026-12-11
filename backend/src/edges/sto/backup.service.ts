import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'

// STO §7 backup record (D-12). The dump itself is made by the host's nightly job (infra/workbench-pg-dump.sh:
// pg_dump -Fc -> <dir>/workbench-<ts>.dump, tmp + rename). The backend only *records* what is on disk, so
// HLT's backup probe (backup_run_v) and wb_backup_age_seconds have one source of truth:
//   - each new finished dump  -> backup_run(kind dump) with bytes + sha256, plus <dump>.manifest.jsonl (one line per
//     stored Artifact: id, path, sha256, size) so a restore can tell which files are missing;
//   - a dump.tmp left > 2 h   -> backup_run(kind dump, failed);
//   - each <dir>/drill/*.json written by infra/workbench-restore-drill.sh -> backup_run(kind drill, restore_seconds);
//   - dumps and manifests beyond the newest `keep` are deleted (STO §8: 14).
// Artifacts are not backed up (G-STO-2); only their manifest is.

export interface BackupOptions {
  dir: string
  keep: number
  tmpStaleMin: number
}

export const DEFAULT_BACKUP_OPTIONS: BackupOptions = {
  dir: '/backup/workbench-pg',
  keep: 14,
  tmpStaleMin: 120,
}

const DUMP = /^workbench-\d{8}-\d{6}\.dump$/

export interface BackupScan {
  dumps: number
  failed: number
  drills: number
  pruned: number
}

export class BackupService {
  private readonly opts: BackupOptions

  constructor(
    private readonly pool: Pool,
    opts: Partial<BackupOptions> = {},
  ) {
    this.opts = { ...DEFAULT_BACKUP_OPTIONS, ...opts }
  }

  async scan(): Promise<BackupScan> {
    const res: BackupScan = { dumps: 0, failed: 0, drills: 0, pruned: 0 }
    const names = await readdir(this.opts.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [] as string[]
      throw err
    })
    const known = new Set(
      (
        await this.pool.query<{ path: string }>(
          `select path from backup_run where path is not null`,
        )
      ).rows.map((r) => r.path),
    )
    for (const name of names.sort()) {
      if (known.has(name)) continue
      const full = join(this.opts.dir, name)
      if (DUMP.test(name)) {
        res.dumps++
        const st = await stat(full)
        const magic = await readMagic(full)
        if (magic !== 'PGDMP' || st.size === 0) {
          await this.record('dump', name, 'failed', {
            bytes: st.size,
            at: st.mtime,
            error: 'not a pg_dump custom archive',
          })
          res.failed++
          continue
        }
        await this.record('dump', name, 'succeeded', {
          bytes: st.size,
          at: st.mtime,
          sha256: await sha256File(full),
        })
        await this.writeManifest(full)
      } else if (name.endsWith('.dump.tmp')) {
        const st = await stat(full)
        if (Date.now() - st.mtimeMs > this.opts.tmpStaleMin * 60_000) {
          await this.record('dump', name, 'failed', {
            bytes: st.size,
            at: st.mtime,
            error: 'dump never finished',
          })
          res.failed++
        }
      }
    }
    res.drills = await this.scanDrills(known)
    res.pruned = await this.prune(names)
    return res
  }

  private async scanDrills(known: Set<string>): Promise<number> {
    const dir = join(this.opts.dir, 'drill')
    const names = await readdir(dir).catch(() => [] as string[])
    let n = 0
    for (const name of names.sort()) {
      const rel = `drill/${name}`
      if (!name.endsWith('.json') || known.has(rel)) continue
      const d = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
        ok: boolean
        startedAt: string
        finishedAt: string
        restoreSeconds?: number
        error?: string
      }
      await this.record('drill', rel, d.ok ? 'succeeded' : 'failed', {
        at: new Date(d.finishedAt),
        startedAt: new Date(d.startedAt),
        restoreSeconds: d.restoreSeconds,
        error: d.error,
      })
      n++
    }
    return n
  }

  private async record(
    kind: 'dump' | 'drill',
    path: string,
    state: 'succeeded' | 'failed',
    v: {
      bytes?: number
      at: Date
      startedAt?: Date
      sha256?: string
      restoreSeconds?: number
      error?: string
    },
  ): Promise<void> {
    await this.pool.query(
      `insert into backup_run (kind, started_at, finished_at, state, bytes, sha256, path, restore_seconds, error)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        kind,
        v.startedAt ?? v.at,
        v.at,
        state,
        v.bytes ?? null,
        v.sha256 ?? null,
        path,
        v.restoreSeconds ?? null,
        v.error ?? null,
      ],
    )
  }

  private async writeManifest(dumpPath: string): Promise<void> {
    const { rows } = await this.pool.query<{
      id: string
      path: string
      sha256: string
      size: string
    }>(`select id, path, sha256, size from artifact where state = 'stored' order by path`)
    await writeFile(
      `${dumpPath}.manifest.jsonl`,
      rows.map((r) => JSON.stringify({ ...r, size: Number(r.size) })).join('\n') +
        (rows.length ? '\n' : ''),
    )
  }

  // Keep the newest `keep` dumps (each with its manifest); the record rows stay (their own 90-day policy).
  private async prune(names: string[]): Promise<number> {
    const dumps = names
      .filter((n) => DUMP.test(n))
      .sort()
      .reverse()
    let n = 0
    // Never prune below one kept dump, whatever `keep` says (slice(NaN) would be slice(0): delete everything).
    const keep = Number.isInteger(this.opts.keep) && this.opts.keep >= 1 ? this.opts.keep : 1
    for (const old of dumps.slice(keep)) {
      await rm(join(this.opts.dir, old), { force: true })
      await rm(join(this.opts.dir, `${old}.manifest.jsonl`), { force: true })
      n++
    }
    return n
  }
}

async function readMagic(path: string): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(5)
    await fh.read(buf, 0, 5, 0)
    return buf.toString('latin1')
  } finally {
    await fh.close()
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })
}
