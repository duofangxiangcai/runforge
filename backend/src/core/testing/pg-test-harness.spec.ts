import { PG_REQUIRED, SKIP_MESSAGE, pgTestConfig, pgTestHarness } from './pg-test-harness'

// Port 1 refuses the connection at once, so the unreachable path needs no timeout.
const UNREACHABLE = { ...pgTestConfig(), host: '127.0.0.1', port: 1 }

describe('pgTestHarness skip path', () => {
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  it('skips cleanly when the database is unreachable and Postgres is not required', async () => {
    const db = pgTestHarness({ schema: 'harness_skip_spec', config: UNREACHABLE, required: false })
    await db.setup()
    expect(db.ok).toBe(false)
    expect(warn).toHaveBeenCalledWith(SKIP_MESSAGE)
    expect(() => db.pool).toThrow(/no pool/)
    await expect(db.teardown()).resolves.toBeUndefined()
  })

  it('fails loudly when Postgres is required and unreachable', async () => {
    const db = pgTestHarness({ config: UNREACHABLE, required: true })
    await expect(db.setup()).rejects.toThrow(/WORKFLOW_PG_REQUIRED=1 but Postgres is unreachable/)
    expect(warn).not.toHaveBeenCalled()
  })

  it('rejects a schema name that is not a plain identifier', () => {
    expect(() => pgTestHarness({ schema: 'x; drop table y' })).toThrow(/plain identifier/)
  })

  it('refuses the public schema before any SQL runs', () => {
    expect(() => pgTestHarness({ schema: 'public' })).toThrow(/refusing schema "public"/)
  })

  it('refuses a schema name without a _spec or _test suffix', () => {
    expect(() => pgTestHarness({ schema: 'workflow' })).toThrow(/must end in _spec or _test/)
    expect(() => pgTestHarness({ schema: 'spec_workflow' })).toThrow(/must end in _spec or _test/)
  })

  it('accepts spec-private names without touching the database', () => {
    expect(pgTestHarness({ schema: 'approval_repo_spec' }).schema).toBe('approval_repo_spec')
    expect(pgTestHarness({ schema: 'wf_claim_station_e2e_test' }).schema).toBe(
      'wf_claim_station_e2e_test',
    )
  })
})

describe('pgTestHarness against a reachable database', () => {
  const db = pgTestHarness({ schema: 'harness_a_spec' })

  beforeAll(() => db.setup())
  afterAll(() => db.teardown())

  it('pins search_path to the private schema and drops it afterwards', async () => {
    if (!db.ok) return
    const { rows } = await db.pool.query('select current_schema() as s')
    expect(rows[0].s).toBe('harness_a_spec')
    await db.pool.query('create table t (id int)')
    const second = pgTestHarness({ schema: 'harness_b_spec' })
    await second.setup()
    await second.pool.query('create table t (id int)')
    await second.teardown()
    const gone = await db.pool.query(
      `select 1 from information_schema.schemata where schema_name = 'harness_b_spec'`,
    )
    expect(gone.rowCount).toBe(0)
  })

  it('knows whether the run requires a database', () => {
    expect(typeof PG_REQUIRED).toBe('boolean')
  })
})
