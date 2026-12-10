import { Pool } from 'pg'
import { guardPoolErrors } from '../db/pool-errors'
import { parsePositiveEnv } from '../util/env-number'

export interface KbPgConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
  dim: number
}

// The KB vector store lives on a separate server from the global PG_POOL; absent KB_PG_HOST => no
// pgvector store (the module falls back to InMemoryKbStore).
export function readKbPgConfig(get: (key: string) => string | undefined): KbPgConfig | null {
  const host = get('KB_PG_HOST')
  if (!host) {
    return null
  }
  return {
    host,
    port: Number(get('KB_PG_PORT') ?? '5432'),
    database: get('KB_PG_DB') ?? 'workbench_kb',
    user: get('KB_PG_USER') ?? '',
    password: get('KB_PG_PASSWORD') ?? '',
    dim: parsePositiveEnv(get('KB_PG_VECTOR_DIM'), 1024),
  }
}

// pgvector's out-of-the-box HNSW defaults are wrong for this workload on two counts, so every pooled
// connection is tuned before it serves a query:
//
//   - `ef_search` (default 40) is the dynamic candidate list size. It must be at least as large as the
//     depth a query asks for, or the tail of the result is degraded — and PgVectorKbStore.search asks
//     its vector leg for RRF_K (60) candidates, precisely the ones that rely on fusion to surface.
//   - `iterative_scan` (default 'off') decides what happens when a filter is applied *after* the index
//     scan. Visibility is pushed down as a WHERE alongside the ANN order-by, so an ef_search-sized
//     candidate set can be filtered down to far fewer rows than requested — or, for a user who sees
//     little of the corpus, to none. 'relaxed_order' keeps scanning until the depth is met, trading
//     exact distance ordering (which RRF discards anyway — it fuses by rank) for candidate coverage.
//
// `hnsw.*` are prefixed GUCs, so these SETs are accepted as placeholders on a fresh connection and
// adopted when pgvector loads later in the session — no `LOAD 'vector'` needed. node-pg dispatches a
// client's queries FIFO, so issuing them synchronously in the `connect` handler puts them ahead of
// whatever the borrower runs next.
const HNSW_EF_SEARCH = 128

export function createKbPgPool(cfg: KbPgConfig): Pool {
  const pool = new Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // connectionTimeoutMillis only bounds ACQUIRING a connection — once a query is sent over one that
    // goes stale mid-life (e.g. the remote host reboots and the TCP session dies without a clean RST,
    // as happens through most NATs/firewalls), the query can hang forever instead of erroring, wedging
    // KbModule's RefreshQueue in 'running' permanently (single-worker, no timeout → no future refresh
    // ever runs again; a 2026-07-20 incident: 80.10.134's ~2.5-day outage left this pool's in-flight
    // query hung for hours after the host came back, with the app otherwise healthy). statement_timeout
    // is enforced server-side (kills it even if only the server-to-client leg is silently dead);
    // query_timeout is the client-side mirror (also finite if the query never reaches the server).
    statement_timeout: 30_000,
    query_timeout: 30_000,
  })
  // An *idle* client's connection dying is the pool's business, not the process's — this is exactly
  // the 2026-07-20 NAT-drop incident described above. pg.Pool emits 'error' for it, and with no
  // listener Node's EventEmitter rethrows the error as an uncaught exception, taking the whole
  // process down over one dead idle connection. The same holds for a checked-out client, which pg-pool
  // leaves without any listener; guardPoolErrors covers both (pool-errors.ts).
  guardPoolErrors(pool, 'kb pool')
  pool.on('connect', (client) => {
    // Both SETs go in ONE query: issuing them as two back-to-back client.query() calls is deprecated
    // in pg@8 (the second starts while the first is in flight) and removed in pg@9, while awaiting the
    // first before sending the second would let the borrower's own query slip in between them.
    // Swallow failures: a pgvector too old to know `iterative_scan` leaves the SET as an inert
    // placeholder rather than erroring, but an unhandled rejection here would take the process down
    // over a tuning hint. Losing the tuning degrades recall; it never breaks search.
    void client
      .query(`set hnsw.ef_search = ${HNSW_EF_SEARCH}; set hnsw.iterative_scan = 'relaxed_order'`)
      .catch(() => undefined)
  })
  return pool
}
