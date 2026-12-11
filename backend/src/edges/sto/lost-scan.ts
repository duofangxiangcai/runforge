import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { HltService } from '../hlt/hlt.service'

// G-STO-2: artifacts are not backed up, so after a restore (or an SSD loss) rows say `stored` for files that are gone.
// This scan walks the stored artifacts by id, marks every row whose file is missing `lost` (reads then answer
// `absent: lost`, a required Source holds the Run with that artifact id) and raises (sto, artifact-lost) once with the
// count; it recovers when a full pass finds nothing missing. Runs hourly (`sto.verify`).
// Every `hashEvery`-th present file (up to 64 MiB) is also hashed: a file whose bytes no longer match the row's sha256
// (torn write, bit rot) is treated as lost too, so a reader never gets bytes the row does not describe.
export async function markLostArtifacts(
  pool: Pool,
  root: string,
  hlt: Pick<HltService, 'raise' | 'recover'>,
  pageSize = 500,
  hashEvery = 50,
): Promise<{ checked: number; lost: number; hashed: number }> {
  let after = '00000000-0000-0000-0000-000000000000'
  let checked = 0
  let hashed = 0
  const lostIds: string[] = []
  for (;;) {
    const { rows } = await pool.query<{ id: string; path: string; sha256: string; size: string }>(
      `select id, path, sha256, size from artifact where state = 'stored' and id > $1 order by id limit $2`,
      [after, pageSize],
    )
    if (rows.length === 0) break
    for (const r of rows) {
      checked++
      const file = join(root, r.path)
      if (
        !(await stat(file).then(
          () => true,
          () => false,
        ))
      )
        lostIds.push(r.id)
      else if (checked % hashEvery === 0 && Number(r.size) <= 64 * 2 ** 20) {
        hashed++
        if ((await sha256Of(file).catch(() => null)) !== r.sha256) lostIds.push(r.id)
      }
    }
    after = rows[rows.length - 1].id
  }
  if (lostIds.length > 0) {
    await pool.query(`update artifact set state = 'lost' where id = any($1) and state = 'stored'`, [
      lostIds,
    ])
    await hlt.raise('sto', 'artifact-lost', { count: lostIds.length, sample: lostIds.slice(0, 5) })
  } else {
    await hlt.recover('sto', 'artifact-lost')
  }
  return { checked, lost: lostIds.length, hashed }
}

function sha256Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('error', reject)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
  })
}
