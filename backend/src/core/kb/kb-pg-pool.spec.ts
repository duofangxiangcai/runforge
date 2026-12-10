import { Pool } from 'pg'
import { RRF_K } from './hybrid-search'
import { createKbPgPool, readKbPgConfig } from './kb-pg-pool'

describe('readKbPgConfig', () => {
  it('returns null when KB_PG_HOST is absent', () => {
    expect(readKbPgConfig(() => undefined)).toBeNull()
  })
  it('reads the KB_PG_* group with dim defaulting to 1024', () => {
    const env: Record<string, string> = {
      KB_PG_HOST: '203.0.113.10',
      KB_PG_PORT: '5432',
      KB_PG_DB: 'workbench_kb',
      KB_PG_USER: 'kb_app',
      KB_PG_PASSWORD: 'pw',
    }
    expect(readKbPgConfig((k) => env[k])).toEqual({
      host: '203.0.113.10',
      port: 5432,
      database: 'workbench_kb',
      user: 'kb_app',
      password: 'pw',
      dim: 1024,
    })
  })
  it('honours KB_PG_VECTOR_DIM', () => {
    const env: Record<string, string> = {
      KB_PG_HOST: 'h',
      KB_PG_USER: 'u',
      KB_PG_PASSWORD: 'p',
      KB_PG_VECTOR_DIM: '64',
    }
    expect(readKbPgConfig((k) => env[k])?.dim).toBe(64)
  })
})

describe('createKbPgPool', () => {
  it('sets a finite statement/query timeout so a stale connection cannot hang a query forever', async () => {
    // 2026-07-20 incident: connectionTimeoutMillis only bounds acquiring a connection, not a query sent
    // over one that goes stale mid-life — that hung indefinitely and wedged the single-worker
    // RefreshQueue in 'running' permanently. Both the server-side and client-side guard must be finite.
    const pool = createKbPgPool({
      host: 'h',
      port: 5432,
      database: 'd',
      user: 'u',
      password: 'p',
      dim: 1024,
    })
    try {
      expect(pool.options.statement_timeout).toBeGreaterThan(0)
      expect(pool.options.query_timeout).toBeGreaterThan(0)
    } finally {
      await pool.end()
    }
  })

  it('survives an idle client dying instead of taking the process down', async () => {
    // 2026-07-20 NAT-drop incident: pg.Pool emits 'error' when an *idle* client's connection dies.
    // With no 'error' listener, Node's EventEmitter rethrows it as an uncaught exception. This must
    // stay a logged event, not a crash.
    const pool = createKbPgPool({
      host: 'h',
      port: 5432,
      database: 'd',
      user: 'u',
      password: 'p',
      dim: 1024,
    })
    try {
      expect(() =>
        pool.emit('error', new Error('terminating connection due to administrator command')),
      ).not.toThrow()
    } finally {
      await pool.end()
    }
  })
})

// The two GUCs below are what every `PgVectorKbStore.search` runs under. They are asserted against a
// real connection rather than a mock on purpose: `hnsw.*` are prefixed *placeholder* GUCs, so a `SET`
// that pgvector never adopts still succeeds client-side — only a live `SHOW`, taken after the
// extension has loaded into the session, proves the value actually took.
describe('createKbPgPool — HNSW search tuning (integration, real pgvector)', () => {
  const cfg = {
    host: process.env.KB_PG_HOST ?? '203.0.113.10',
    port: Number(process.env.KB_PG_PORT ?? '5432'),
    database: process.env.KB_PG_DB ?? 'workbench_kb',
    user: process.env.KB_PG_USER ?? 'kb_app',
    password: process.env.KB_PG_PASSWORD ?? '',
    dim: Number(process.env.KB_PG_VECTOR_DIM ?? '1024'),
  }
  let ok = false
  beforeAll(async () => {
    const probe = new Pool({ ...cfg, connectionTimeoutMillis: 3000, max: 1 })
    try {
      await probe.query('select 1')
      ok = true
    } catch {
      // Mirrors pgvector-kb-store.spec.ts: CI sets KB_PG_REQUIRED and must fail loudly rather than
      // false-green; a local run without the KB database skips.
      if (process.env.KB_PG_REQUIRED) {
        throw new Error(`pgvector unreachable at ${cfg.host}:${cfg.port} but KB_PG_REQUIRED is set`)
      }
      console.warn('SKIP: pgvector unreachable at ' + cfg.host + ':' + cfg.port)
    } finally {
      await probe.end()
    }
  })

  // `show hnsw.*` only resolves once pgvector is loaded into the session, and the module loads lazily
  // on first use of the vector type — hence the throwaway cast. Returns null when the database is
  // unreachable so each `it` can skip.
  const showHnsw = async (name: string): Promise<string | null> => {
    if (!ok) {
      return null
    }
    const pool = createKbPgPool(cfg)
    try {
      await pool.query(`select '[1,2,3]'::vector`)
      const { rows } = await pool.query(`show hnsw.${name}`)
      return rows[0][`hnsw.${name}`] as string
    } finally {
      await pool.end()
    }
  }

  it('gives every pooled connection an ef_search that covers the RRF candidate depth', async () => {
    // PgVectorKbStore.search asks its vector leg for RRF_K candidates. pgvector's default ef_search is
    // 40 — below that depth the tail of the leg is degraded, and the tail is exactly the set that
    // depends on fusion to surface.
    const efSearch = await showHnsw('ef_search')
    if (efSearch === null) {
      return
    }
    expect(Number(efSearch)).toBeGreaterThanOrEqual(RRF_K)
  })

  it('enables iterative index scans so visibility filtering cannot starve the candidate set', async () => {
    // Visibility is pushed down as a WHERE alongside the ANN order-by, so filtering happens *after*
    // the index scan. Without iterative scans an ef_search-sized candidate set can be filtered down to
    // far fewer rows than the caller asked for — or, when a user sees little, to none at all.
    const iterativeScan = await showHnsw('iterative_scan')
    if (iterativeScan === null) {
      return
    }
    expect(iterativeScan).not.toBe('off')
  })
})
