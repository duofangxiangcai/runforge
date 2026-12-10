import 'dotenv/config' // plain Jest specs don't auto-load .env before the probe below runs.
import { ConfigModule } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import type { INestApplication } from '@nestjs/common'
import { Pool } from 'pg'
import { CoreModule } from '../core/core.module'
import { DatabaseModule } from '../core/db/database.module'
import { ProjectsModule } from './projects.module'

// `project_member.user_id` is `references users(id)`, and `users` is created by UsersService —
// a different module, whose bootstrap hook has no ordering relationship to this one. On a database
// holding neither table the process therefore dies at boot with
// `42P01 relation "users" does not exist`.
//
// handoff-entry.controller.ts already carries the fix for its own edge ("make sure the parent
// tables exist first (idempotent), so a fresh-DB bootstrap doesn't depend on controller init
// order") — projects -> users was the one that got missed. Found on 203.0.113.10 during the REQ-0038
// live bring-up against a freshly created database; every other spec here mocks ProjectsRepo, so
// none of them runs the DDL at all.
//
// Boots into a schema this test creates empty, rather than the ambient one, which on any developer
// machine already holds `users`.
const SCHEMA = 'projects_virgin_boot_probe'
const REQUIRED = process.env.WORKFLOW_PG_REQUIRED === '1'

describe('ProjectsModule — bootstrapping a virgin database', () => {
  let ok = false
  const pool = new Pool({
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
    database: process.env.DB_NAME,
    connectionTimeoutMillis: 3000,
    max: 1,
  })

  beforeAll(async () => {
    try {
      await pool.query('select 1')
      ok = true
    } catch {
      if (REQUIRED) throw new Error('WORKFLOW_PG_REQUIRED=1 but Postgres is unreachable')
      console.warn('SKIP: app Postgres unreachable')
    }
  }, 30_000)

  afterAll(async () => {
    if (ok) await pool.query(`drop schema if exists "${SCHEMA}" cascade`)
    await pool.end()
  })

  it('creates project_member on a schema where users does not exist yet', async () => {
    if (!ok) return
    // The point of the test: nothing has ever run against this schema.
    await pool.query(`drop schema if exists "${SCHEMA}" cascade`)
    const saved = process.env.DB_SCHEMA
    process.env.DB_SCHEMA = SCHEMA
    let app: INestApplication | undefined
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true }),
          DatabaseModule,
          CoreModule,
          ProjectsModule,
        ],
      }).compile()
      app = moduleRef.createNestApplication()
      await app.init()
      const { rows } = await pool.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = $1`,
        [SCHEMA],
      )
      expect(rows.map((r) => r.table_name)).toContain('project_member')
    } finally {
      if (saved === undefined) delete process.env.DB_SCHEMA
      else process.env.DB_SCHEMA = saved
      await app?.close()
    }
  }, 30_000)
})
