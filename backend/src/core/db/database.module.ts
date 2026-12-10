import { Global, Inject, Logger, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Pool, type PoolConfig } from 'pg'
import { parseEnvNumber } from '../util/env-number'
import { enableDdlGate, runIdempotentDdl } from './ddl'
import { guardPoolErrors } from './pool-errors'
import { assertSafeSchema, pinSearchPath } from './schema-guard'

// Injection token for the shared pg connection pool.
export const PG_POOL = 'PG_POOL'

export const DEFAULT_DB_POOL_MAX = 20
// Server-side and client-side cap on one statement, plus a cap on a session left idle inside an open
// transaction. Without them a socket that dies mid-query hangs its borrower forever, and the
// advisory-lock holders (SweepLock, EvalLock) hold a pooled client for minutes at a time, so one hang
// there also removes a connection for everyone else. Same reasoning as the KB pool (kb-pg-pool.ts).
// The lock clients run no transaction, so idle_in_transaction_session_timeout never touches them.
const DB_STATEMENT_TIMEOUT_MS = 60_000

export function appPoolOptions(config: Pick<ConfigService, 'get'>): PoolConfig {
  return {
    host: config.get<string>('DB_HOST'),
    port: Number(config.get<string>('DB_PORT', '5432')),
    user: config.get<string>('DB_USER'),
    password: config.get<string>('DB_PASSWORD'),
    database: config.get<string>('DB_NAME'),
    max: parseEnvNumber(config.get<string>('DB_POOL_MAX'), DEFAULT_DB_POOL_MAX, {
      integer: true,
      min: 1,
    }),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: DB_STATEMENT_TIMEOUT_MS,
    query_timeout: DB_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: DB_STATEMENT_TIMEOUT_MS,
  }
}

// Connects the backend to the team Postgres (config from env / .env, never hard-coded). The pool is
// `@Global` so any module can `@Inject(PG_POOL)`. search_path is pinned to the app schema so all
// unqualified table names live under it (keeps this app isolated from other DBs on the shared server).
//
// Ensuring the schema exists is the app's job: `SET search_path TO "app", public` silently resolves
// to `public` when `app` is absent, so without this the pin is a no-op and current_schema() lies.
// `ensureSchema` runs once at bootstrap, before any feature touches the DB.
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const schema = assertSafeSchema(config.get<string>('DB_SCHEMA', 'app'))
        const pool = new Pool(appPoolOptions(config))
        // Pin search_path on every new physical connection (failure handled, see schema-guard.ts).
        pinSearchPath(pool, schema)
        // A dead connection is logged and discarded, never an uncaught exception (pool-errors.ts).
        guardPoolErrors(pool, 'app pool')
        return pool
      },
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseModule.name)

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly config: ConfigService,
  ) {}

  // An idle pooled client holds a socket open for `idleTimeoutMillis` (30 s) and keeps the event
  // loop alive, so without this a SIGTERM'd process lingers for that long after `app.close()`. It
  // is the shutdown hook, not the destroy hook, so every module's destroy work can still query.
  // `PG_POOL` may be bound to null (no-database deployment shape, and composed specs), so guard it.
  async onApplicationShutdown(): Promise<void> {
    if (this.pool && !this.pool.ended) await this.pool.end()
  }

  // Create the app schema if it isn't there yet, so the pinned search_path actually resolves to it.
  // Runs in `onModuleInit` (before any `onApplicationBootstrap`), so feature modules that create their
  // tables at bootstrap can rely on the schema already existing.
  async onModuleInit(): Promise<void> {
    const schema = assertSafeSchema(this.config.get<string>('DB_SCHEMA', 'app'))
    await runIdempotentDdl(this.pool, `CREATE SCHEMA IF NOT EXISTS "${schema}"`)
    this.logger.log(`Ensured Postgres schema "${schema}" exists`)
    // From here on every runIdempotentDdl on this pool skips statements already recorded (ddl.ts).
    await enableDdlGate(this.pool, this.config.get<string>('SCHEMA_DDL_ALWAYS') === '1')
  }
}
