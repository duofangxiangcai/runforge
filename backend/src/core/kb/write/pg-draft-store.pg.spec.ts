import { Pool } from 'pg'
import { assembleDraft } from './draft'
import {
  ChainHasNoDraftError,
  ChainIdCollisionError,
  ChainPromptError,
  ChainRequesterError,
  ChainWikiError,
  UnknownChainError,
} from './draft-store'
import { PostgresDraftStore } from './pg-draft-store'
import { type Draft } from './write-shapes'

// Real Postgres, deliberately. What this store IS is the SQL: the pair key, the cascade behind
// `close`, the order a re-put moves a draft to, and a round that is counted in one statement so two
// callers cannot both spend it. A fake pool has no SQL engine, so every one of those would be an
// assertion about the fake (`audit.store.postgres.spec.ts` says the same of its own).
//
// Connection convention copied from `audit.store.collision.pg.spec.ts:11`, including the
// `WORKFLOW_PG_REQUIRED` posture: on CI a failed connection throws, so these rows can never look
// covered while running none; locally with no database every test early-returns.
const REQUIRED = process.env.WORKFLOW_PG_REQUIRED === '1'

const CONFIG = {
  host: process.env.WORKFLOW_PG_HOST ?? 'localhost',
  port: Number(process.env.WORKFLOW_PG_PORT ?? 5432),
  user: process.env.WORKFLOW_PG_USER ?? 'postgres',
  password: process.env.WORKFLOW_PG_PASSWORD ?? 'postgres',
  database: process.env.WORKFLOW_PG_DB ?? 'workbench_workflow_test',
}

// A private schema, because jest workers run in parallel and two specs creating a table of one name
// on one database fail intermittently.
const SCHEMA = 'kb_draft_store_spec'

const WIKI = 'general-wiki'
const OTHER_WIKI = 'ai-workbench'
const OPENER = 'documentation-agent'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
const OPENED_AT = '2026-09-09T08:00:00.000Z'
const CREATED_AT = '2026-09-09T08:05:00.000Z'

function modifyPatch(path: string, line: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' # Heading',
    '-old line',
    `+${line}`,
    '',
  ].join('\n')
}

// Real drafts rather than literals, so the ids under test are the content hashes the store is keyed
// by, the way `draft-store.spec.ts` builds them.
function draftFor(chain: string, line = 'new line', wiki = WIKI): Draft {
  const path = 'memory.md'
  return assembleDraft({
    chain,
    material: {
      wiki,
      base: BASE,
      patch: modifyPatch(path, line),
      pages: [{ path, content: `# Heading\n${line}\n` }],
    },
    class: { kind: 'free' },
    checks: [],
    rounds: 0,
    reviewRounds: 0,
    capped: false,
    createdAt: CREATED_AT,
  })
}

describe('PostgresDraftStore', () => {
  let pool: Pool
  let ok = false

  const storeWith = (opts: { cap?: number; newChainId?: () => string } = {}) =>
    new PostgresDraftStore(pool, { now: () => OPENED_AT, ...opts })

  beforeAll(async () => {
    const bootstrap = new Pool(CONFIG)
    try {
      await bootstrap.query(`drop schema if exists ${SCHEMA} cascade`)
      await bootstrap.query(`create schema ${SCHEMA}`)
      ok = true
    } catch (err) {
      if (REQUIRED) {
        throw new Error(`WORKFLOW_PG_REQUIRED=1 but Postgres is unreachable: ${String(err)}`)
      }
    } finally {
      await bootstrap.end()
    }
    if (!ok) return
    pool = new Pool({ ...CONFIG, options: `-c search_path=${SCHEMA}` })
    await storeWith().ensureTables()
  })

  afterAll(async () => {
    if (ok) {
      await pool.query(`drop schema if exists ${SCHEMA} cascade`)
      await pool.end()
    }
  })

  it('ensureTables runs twice without complaining, the way a second instance starting does', async () => {
    if (!ok) return
    await expect(storeWith().ensureTables()).resolves.toBeUndefined()
  })

  it('opens a chain with the wiki and the opener, no rounds and no cap flag', async () => {
    if (!ok) return
    const store = storeWith()
    const opened = await store.openChain(WIKI, OPENER)
    expect(opened).toEqual({
      chain: opened.chain,
      wiki: WIKI,
      openedBy: OPENER,
      rounds: 0,
      capped: false,
      createdAt: OPENED_AT,
    })
    expect(await store.chain(opened.chain)).toEqual(opened)
  })

  it('carries a prompt when the chain descends from one, and no key at all when it does not', async () => {
    if (!ok) return
    // The PRESENCE of `userPrompt` is what tells the doc-review agent which caller it serves, so a
    // chain without one must hold no key rather than a null read back as a third state.
    const store = storeWith()
    const asked = await store.openChain(WIKI, OPENER, 'document the cake recipe')
    const station = await store.openChain(WIKI, OPENER)
    expect((await store.chain(asked.chain))?.userPrompt).toBe('document the cake recipe')
    expect(await store.chain(station.chain)).not.toHaveProperty('userPrompt')
  })

  it('carries the party a chain was opened FOR across a restart of this process', async () => {
    if (!ok) return
    // The whole reason this column exists rather than a map beside the workspaces. Only the person
    // who asked for a draft may authorize or confirm it (`write-gate.service.ts`'s
    // `requireRequester`), and the two calls that rule holds are exactly the two that need no
    // workspace, so they are the ones a redeploy lands between. A rule a restart switches off is
    // not a rule, and what it would switch back to is the weaker one this fix replaced.
    //
    // The SECOND store is the restart: a new instance over the same table, holding nothing of what
    // the first one knew.
    const opened = await storeWith().openChain(WIKI, OPENER, undefined, 'malte')

    const afterRestart = await storeWith().chain(opened.chain)

    expect(afterRestart?.requestedBy).toBe('malte')
    // And the absent case survives as an absent KEY rather than as a null, because the gate reads
    // the presence of this field: a chain opened for nobody keeps the two-party rule it was opened
    // under, and that is also every chain that was already open when the column was added.
    const forItself = await storeWith().openChain(WIKI, OPENER)
    expect(await storeWith().chain(forItself.chain)).not.toHaveProperty('requestedBy')
  })

  it('adds the requester column to a table that predates it, which is every deployed one', async () => {
    if (!ok) return
    // The half a fresh schema can never show, and the half every existing deployment IS: `create
    // table if not exists` is a no-op where the table already stands, so the column would never
    // appear and every chain would read back as one opened for nobody, which is the weaker rule
    // this column exists to end. The table below is the one that shipped before 2026-09-18, written
    // out rather than derived, so this case keeps failing if the migration is ever dropped.
    const legacySchema = `${SCHEMA}_legacy`
    const legacy = new Pool({ ...CONFIG, options: `-c search_path=${legacySchema}` })
    try {
      await legacy.query(`drop schema if exists ${legacySchema} cascade`)
      await legacy.query(`create schema ${legacySchema}`)
      await legacy.query(`CREATE TABLE kb_draft_chain (
        chain       text PRIMARY KEY,
        wiki        text NOT NULL,
        opened_by   text NOT NULL,
        user_prompt text,
        rounds      integer NOT NULL DEFAULT 0,
        capped      boolean NOT NULL DEFAULT false,
        created_at  timestamptz NOT NULL
      )`)
      // A chain that was already open when the column arrived. It has no requester and must read
      // back with no key at all, because nobody recorded who asked and the honest answer about it
      // is the rule it was opened under.
      await legacy.query(
        `INSERT INTO kb_draft_chain (chain, wiki, opened_by, created_at)
         VALUES ('chain-from-before', $1, $2, $3)`,
        [WIKI, OPENER, OPENED_AT],
      )

      const store = new PostgresDraftStore(legacy, { now: () => OPENED_AT })
      await store.ensureTables()

      expect(await store.chain('chain-from-before')).not.toHaveProperty('requestedBy')
      const opened = await store.openChain(WIKI, OPENER, undefined, 'malte')
      expect((await store.chain(opened.chain))?.requestedBy).toBe('malte')
    } finally {
      await legacy.query(`drop schema if exists ${legacySchema} cascade`)
      await legacy.end()
    }
  })

  it('carries the ticket a chain was opened with across a restart, and no key without one', async () => {
    if (!ok) return
    // A station 6 draft held for a person outlives the process that drafted it, and its reviewer
    // judged it against this ticket. The ticket is part of the record the person reads.
    const ticket = {
      ref: 'WO-1',
      details: 'the ticket as written',
      agreedSpecs: ['spec-1 v2: the agreed text'],
      mergeRequestComments: [],
      implementationSummary: 'the station reads the release record',
      commits: [{ hash: 'abc1234', repository: 'ai-workbench' }],
      shippedDiff: { mergeRequest: 'ai-workbench!7', diff: '+a line\n' },
    }
    const opened = await storeWith().openChain(WIKI, OPENER, undefined, undefined, ticket)

    expect((await storeWith().chain(opened.chain))?.ticket).toEqual(ticket)
    const without = await storeWith().openChain(WIKI, OPENER)
    expect(await storeWith().chain(without.chain)).not.toHaveProperty('ticket')
  })

  it('carries the declared imports of a chain across a restart, and no key without them', async () => {
    if (!ok) return
    // `UC-KNOW-31`: a rebuilt workspace reads the chain from the store, so a first import stays
    // visible to the copy-state check after a restart.
    const opened = await storeWith().openChain(WIKI, OPENER, undefined, undefined, undefined, [
      'guidelines/a.md',
    ])
    expect((await storeWith().chain(opened.chain))?.imports).toEqual(['guidelines/a.md'])
    const without = await storeWith().openChain(WIKI, OPENER)
    expect(await storeWith().chain(without.chain)).not.toHaveProperty('imports')
  })

  it('adds the ticket column to a table that predates it', async () => {
    if (!ok) return
    // The table as it shipped on 2026-09-18, with the requester column and without the ticket one.
    const legacySchema = `${SCHEMA}_noticket`
    const legacy = new Pool({ ...CONFIG, options: `-c search_path=${legacySchema}` })
    try {
      await legacy.query(`drop schema if exists ${legacySchema} cascade`)
      await legacy.query(`create schema ${legacySchema}`)
      await legacy.query(`CREATE TABLE kb_draft_chain (
        chain        text PRIMARY KEY,
        wiki         text NOT NULL,
        opened_by    text NOT NULL,
        requested_by text,
        user_prompt  text,
        rounds       integer NOT NULL DEFAULT 0,
        capped       boolean NOT NULL DEFAULT false,
        created_at   timestamptz NOT NULL
      )`)
      await legacy.query(
        `INSERT INTO kb_draft_chain (chain, wiki, opened_by, created_at)
         VALUES ('chain-from-before', $1, $2, $3)`,
        [WIKI, OPENER, OPENED_AT],
      )

      const store = new PostgresDraftStore(legacy, { now: () => OPENED_AT })
      await store.ensureTables()

      expect(await store.chain('chain-from-before')).not.toHaveProperty('ticket')
      const ticket = {
        ref: 'WO-2',
        details: 'd',
        agreedSpecs: [],
        mergeRequestComments: [],
        implementationSummary: 's',
        commits: [{ hash: 'def5678', repository: 'ai-workbench' }],
      }
      const opened = await store.openChain(WIKI, OPENER, undefined, undefined, ticket)
      expect((await store.chain(opened.chain))?.ticket).toEqual(ticket)
    } finally {
      await legacy.query(`drop schema if exists ${legacySchema} cascade`)
      await legacy.end()
    }
  })

  it('answers the chains one party opened before a cut-off, for the retention of held chains', async () => {
    if (!ok) return
    const at = (iso: string) => new PostgresDraftStore(pool, { now: () => iso })
    const old = await at('2020-01-01T00:00:00.000Z').openChain(WIKI, 'station-6-retention')
    await at('2020-01-01T00:00:00.000Z').openChain(WIKI, OPENER)
    await at('2020-03-01T00:00:00.000Z').openChain(WIKI, 'station-6-retention')

    const found = await storeWith().chainsOpenedBefore(
      'station-6-retention',
      '2020-02-01T00:00:00.000Z',
    )

    expect(found.map((c) => c.chain)).toEqual([old.chain])
  })

  it('answers undefined for a chain nobody opened, rather than refusing', async () => {
    if (!ok) return
    expect(await storeWith().chain('never-opened')).toBeUndefined()
  })

  it('refuses a chain that names no wiki, one whose prompt says nothing, and a blank requester', async () => {
    if (!ok) return
    const store = storeWith()
    await expect(store.openChain('   ', OPENER)).rejects.toBeInstanceOf(ChainWikiError)
    await expect(store.openChain(WIKI, OPENER, '  ')).rejects.toBeInstanceOf(ChainPromptError)
    // Refused rather than stored as nobody: a blank requester reads as though the chain were bound
    // to a person while binding it to no one, which turns the rule off on the input that looks
    // like it turned it on.
    await expect(store.openChain(WIKI, OPENER, undefined, ' ')).rejects.toBeInstanceOf(
      ChainRequesterError,
    )
  })

  it('refuses a second chain under one id, so two chains never share one budget', async () => {
    if (!ok) return
    const store = storeWith({ newChainId: () => 'chain-fixed' })
    await store.openChain(WIKI, OPENER)
    await expect(store.openChain(WIKI, OPENER)).rejects.toBeInstanceOf(ChainIdCollisionError)
  })

  it('keeps a draft under the PAIR, so an id in one chain never reads the draft of another', async () => {
    if (!ok) return
    const store = storeWith()
    const mine = await store.openChain(WIKI, OPENER)
    const yours = await store.openChain(WIKI, 'ines')
    const draft = draftFor(mine.chain)
    const twin = { ...draftFor(yours.chain), id: draft.id }
    await store.put(draft)
    await store.put(twin)
    expect((await store.get(mine.chain, draft.id))?.chain).toBe(mine.chain)
    expect((await store.get(yours.chain, draft.id))?.chain).toBe(yours.chain)
    expect(await store.get('never-opened', draft.id)).toBeUndefined()
  })

  it('hands back the draft it was given, field for field', async () => {
    if (!ok) return
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    const draft = draftFor(chain)
    await store.put(draft)
    expect(await store.get(chain, draft.id)).toEqual(draft)
  })

  it('refuses a draft for a wiki the chain is not bound to, naming both', async () => {
    if (!ok) return
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    await expect(store.put(draftFor(chain, 'new line', OTHER_WIKI))).rejects.toThrow(
      new RegExp(`bound to the wiki "${WIKI}".*writes "${OTHER_WIKI}"`),
    )
  })

  it('refuses a draft for a chain nobody opened, rather than letting the key do it', async () => {
    if (!ok) return
    await expect(storeWith().put(draftFor('never-opened'))).rejects.toBeInstanceOf(
      UnknownChainError,
    )
  })

  it('answers the latest draft as the one produced last, and the history in that order', async () => {
    if (!ok) return
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    const first = draftFor(chain, 'first line')
    const second = draftFor(chain, 'second line')
    await store.put(first)
    await store.put(second)
    expect((await store.latest(chain))?.id).toBe(second.id)
    expect((await store.drafts(chain)).map((draft) => draft.id)).toEqual([first.id, second.id])
  })

  it('moves a draft produced again to the END of the order, so latest is the one just produced', async () => {
    if (!ok) return
    // A round that falls back to earlier content produces that content again, under the id it
    // already had because the id is the content hash. While the entry stayed where it was, `latest`
    // answered an older draft than the one the chain had just produced, and the person waiting at
    // the capped exit was handed a draft that is not the one waiting for them.
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    const first = draftFor(chain, 'first line')
    const second = draftFor(chain, 'second line')
    await store.put(first)
    await store.put(second)
    await store.put(first)
    expect((await store.latest(chain))?.id).toBe(first.id)
    expect((await store.drafts(chain)).map((draft) => draft.id)).toEqual([second.id, first.id])
  })

  it('answers undefined for the latest draft of a chain that holds none', async () => {
    if (!ok) return
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    expect(await store.latest(chain)).toBeUndefined()
    expect(await store.drafts(chain)).toEqual([])
  })

  it('counts exactly cap rounds and then ends them, flagging the draft that waits for the user', async () => {
    if (!ok) return
    const store = storeWith({ cap: 2 })
    const chain = (await store.openChain(WIKI, OPENER)).chain
    const draft = draftFor(chain)
    await store.put(draft)
    expect(await store.spendRound(chain)).toEqual({ kind: 'spent', rounds: 1 })
    expect(await store.spendRound(chain)).toEqual({ kind: 'spent', rounds: 2 })
    const capped = await store.spendRound(chain)
    expect(capped).toMatchObject({ kind: 'capped', rounds: 2, cap: 2 })
    expect(capped.kind === 'capped' && capped.draft.capped).toBe(true)
    // The flag is on the STORED draft and not only on the copy that was handed out: the person is
    // shown what the store holds.
    expect((await store.get(chain, draft.id))?.capped).toBe(true)
    expect((await store.chain(chain))?.capped).toBe(true)
  })

  it('does not count past the cap, so the number in the flag is not how often somebody knocked', async () => {
    if (!ok) return
    const store = storeWith({ cap: 1 })
    const chain = (await store.openChain(WIKI, OPENER)).chain
    await store.put(draftFor(chain))
    await store.spendRound(chain)
    await store.spendRound(chain)
    expect(await store.spendRound(chain)).toMatchObject({ kind: 'capped', rounds: 1 })
    expect((await store.chain(chain))?.rounds).toBe(1)
  })

  it('spends each round once when two calls arrive together', async () => {
    if (!ok) return
    // The in-memory store gets this from being one process's map. Here it is the `rounds < cap`
    // inside the update: two callers that both read the count first and both wrote it back would
    // charge one round twice, which is a person's revision taken from them.
    const store = storeWith({ cap: 4 })
    const chain = (await store.openChain(WIKI, OPENER)).chain
    await store.put(draftFor(chain))
    const outcomes = await Promise.all([
      store.spendRound(chain),
      store.spendRound(chain),
      store.spendRound(chain),
      store.spendRound(chain),
    ])
    expect(outcomes.map((outcome) => outcome.rounds).sort()).toEqual([1, 2, 3, 4])
    expect((await store.chain(chain))?.rounds).toBe(4)
  })

  it('refuses to flag a cap reached in a chain that holds no draft', async () => {
    if (!ok) return
    // The capped outcome carries the draft that goes to the user, and answering with anything at
    // all here would be the store authoring one.
    const store = storeWith({ cap: 0 })
    const chain = (await store.openChain(WIKI, OPENER)).chain
    await expect(store.spendRound(chain)).rejects.toBeInstanceOf(ChainHasNoDraftError)
  })

  it('refuses to spend a round in a chain nobody opened, so an invented one gets no budget', async () => {
    if (!ok) return
    await expect(storeWith().spendRound('never-opened')).rejects.toBeInstanceOf(UnknownChainError)
  })

  it('ends the chain and every draft of it, and says nothing about a chain nobody opened', async () => {
    if (!ok) return
    const store = storeWith()
    const chain = (await store.openChain(WIKI, OPENER)).chain
    const draft = draftFor(chain)
    await store.put(draft)
    await store.close(chain)
    expect(await store.chain(chain)).toBeUndefined()
    expect(await store.get(chain, draft.id)).toBeUndefined()
    expect(await store.drafts(chain)).toEqual([])
    await expect(store.close(chain)).resolves.toBeUndefined()
    await expect(store.close('never-opened')).resolves.toBeUndefined()
  })

  it('hands a chain opened before a restart to the store that comes after it', async () => {
    if (!ok) return
    // The whole point of this implementation. The second store is a different object over the same
    // rows, which is what a restarted process is: the draft the person is looking at is still
    // there, with its rounds, so their request does not end because the backend was redeployed.
    const before = storeWith({ cap: 3 })
    const chain = (await before.openChain(WIKI, OPENER, 'document the cake recipe')).chain
    const draft = draftFor(chain)
    await before.put(draft)
    await before.spendRound(chain)

    const after = storeWith({ cap: 3 })
    expect(await after.chain(chain)).toMatchObject({
      wiki: WIKI,
      openedBy: OPENER,
      userPrompt: 'document the cake recipe',
      rounds: 1,
    })
    expect(await after.get(chain, draft.id)).toEqual(draft)
    expect((await after.latest(chain))?.id).toBe(draft.id)
  })
})
