import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { runIdempotentDdl } from '../../db/ddl'
import {
  assertOpenable,
  chainHasNoDraft,
  chainIdCollision,
  chainWikiMismatch,
  unknownChain,
  type ChainRecord,
  type DraftStorePort,
  type SpendOutcome,
} from './draft-store'
import { DEFAULT_FEEDBACK_CAP, type Draft, type TicketMaterial } from './write-shapes'

// The durable half of `DraftStorePort`, beside `InMemoryDraftStore` and behind the same token
// (`WP-40.5`). It exists for one property the in-memory one cannot have: a draft a person is
// looking at survives a restart of this process, so the request they made does not end because the
// backend was redeployed under them.
//
// **What survives and what does not, stated here rather than discovered later.** The chain, its
// rounds and every draft of it are rows, so after a restart the draft can still be read, authorized
// and pushed: neither `authorize` nor `confirm` needs a workspace, which `write-gate.service.ts`'s
// `dispose` says in the same words. What does NOT come back is the clone the next draft would be a
// diff against: the workspaces are a map in the process that opened them, and the directory left
// under `KB_WRITE_WORKSPACE_ROOT/<chain>` is re-adopted by nothing today, so `draft` and `feedback`
// raise `WorkspaceGoneError` for a chain that outlived its process.
//
// **The draft itself is a jsonb document and the columns are only its key.** A draft is what the
// caller was shown and what a confirmation names by a hash of its content, so this store hands back
// the bytes it was given rather than a record it reassembled from columns: a column per field would
// make every later field of `Draft` a migration, and a reassembly that dropped one would change the
// draft under an id that is a hash of it.
//
// Every refusal comes from the factories in `draft-store.ts` rather than being worded again here.
// Two stores behind one port is exactly the situation where a second wording of a rule drifts from
// the first.

// One row per chain. `created_at` is `timestamptz` and not the ISO string `ChainRecord` carries,
// because an operator reading this table asks how old a chain is, which is arithmetic; the string
// is rendered back from it, and a millisecond-precision instant round trips through it unchanged.
const CHAIN_DDL = `CREATE TABLE IF NOT EXISTS kb_draft_chain (
  chain        text PRIMARY KEY,
  wiki         text NOT NULL,
  opened_by    text NOT NULL,
  requested_by text,
  user_prompt  text,
  ticket       jsonb,
  rounds       integer NOT NULL DEFAULT 0,
  capped       boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL
)`

// `requested_by` added on 2026-09-18, and this statement is what reaches a deployment that already
// has the table: `create table if not exists` is a no-op there, so the column above would never
// appear and every read would answer a chain with no requester, which is precisely the weaker rule
// this column exists to end (`draft-store.ts`'s `ChainRecord.requestedBy`).
//
// NULLABLE rather than defaulted, because absent is a real and correct state for every chain a
// caller opened for itself, and for every chain that was already open when this shipped: those were
// opened before anybody recorded who asked, so the honest answer about them is that nobody knows,
// and the rule that then applies is the one they were opened under.
//
// `add column if not exists` races the same way `create table if not exists` does, and
// `runIdempotentDdl` already covers the code it raises (`ddl.ts`, 42701 duplicate_column).
const CHAIN_REQUESTED_BY_DDL = `ALTER TABLE kb_draft_chain
  ADD COLUMN IF NOT EXISTS requested_by text`

// `ticket` added on 2026-10-06: Station 6's input set, the reviewer's oracle for removals
// (`draft-store.ts`'s `ChainRecord.ticket`). Reaches a deployment that already holds the table the
// way the requester column above does. NULLABLE, because absent is the documentation agent's chain
// and every chain that was already open when this shipped. jsonb rather than columns per field, for
// the reason the draft is jsonb: a later field of the input set must not be a migration.
const CHAIN_TICKET_DDL = `ALTER TABLE kb_draft_chain
  ADD COLUMN IF NOT EXISTS ticket jsonb`

// `imports` added on 2026-10-15: the paths the opener declared to be imports (`UC-KNOW-31`,
// `draft-store.ts`'s `ChainRecord.imports`). NULLABLE, because absent is every ordinary chain and
// every chain already open when this shipped.
const CHAIN_IMPORTS_DDL = `ALTER TABLE kb_draft_chain
  ADD COLUMN IF NOT EXISTS imports jsonb`

// One row per draft, keyed by the PAIR the port is addressed by: "there is deliberately NO
// get-by-id method", and a primary key of the id alone would be that method reintroduced by the
// schema (`draft-store.ts`).
//
// `ON DELETE CASCADE` is `close`: ending a chain ends its drafts, in one statement and with no
// half-closed state to reason about, which is what the in-memory store gets from holding both in
// one entry.
//
// `put_seq` is the order the drafts were produced in. A sequence rather than a timestamp because
// two puts inside one millisecond are two drafts and `latest` has to tell them apart.
const DRAFT_DDL = `CREATE TABLE IF NOT EXISTS kb_draft (
  chain   text NOT NULL REFERENCES kb_draft_chain (chain) ON DELETE CASCADE,
  id      text NOT NULL,
  put_seq bigserial NOT NULL,
  draft   jsonb NOT NULL,
  PRIMARY KEY (chain, id)
)`

// `latest` and the cap's flagging both ask for one chain's highest `put_seq`, which without this is
// a scan of every draft that chain ever produced.
const DRAFT_ORDER_INDEX = `CREATE INDEX IF NOT EXISTS kb_draft_chain_put_seq
  ON kb_draft (chain, put_seq DESC)`

interface ChainRow {
  chain: string
  wiki: string
  opened_by: string
  requested_by: string | null
  user_prompt: string | null
  ticket: TicketMaterial | null
  imports: string[] | null
  rounds: number
  capped: boolean
  created_at: Date
}

export class PostgresDraftStore implements DraftStorePort {
  // From the constructor and never from the environment, for the reason `InMemoryDraftStore` gives:
  // a store that read `KB_WRITE_FEEDBACK_CAP` itself would answer one cap in a test and another in
  // a deployment, and the number in the flag the user gets would depend on which was right.
  readonly cap: number

  private readonly now: () => string
  private readonly newChainId: () => string

  constructor(
    private readonly pool: Pool,
    opts: { cap?: number; now?: () => string; newChainId?: () => string } = {},
  ) {
    this.cap = opts.cap ?? DEFAULT_FEEDBACK_CAP
    this.now = opts.now ?? (() => new Date().toISOString())
    this.newChainId = opts.newChainId ?? randomUUID
  }

  // Run once at bootstrap by the module that binds this store, the way `KbSourceStateStore` and
  // `AuditStore` run theirs. `runIdempotentDdl` is what makes two instances starting together safe:
  // `if not exists` is not atomic, so the loser of the catalog race gets a hard error rather than a
  // no-op (`ddl.ts`).
  async ensureTables(): Promise<void> {
    await runIdempotentDdl(this.pool, CHAIN_DDL)
    // After the table and before anything reads it: a deployment that already holds the table gets
    // the column here and nowhere else.
    await runIdempotentDdl(this.pool, CHAIN_REQUESTED_BY_DDL)
    await runIdempotentDdl(this.pool, CHAIN_TICKET_DDL)
    await runIdempotentDdl(this.pool, CHAIN_IMPORTS_DDL)
    await runIdempotentDdl(this.pool, DRAFT_DDL)
    await runIdempotentDdl(this.pool, DRAFT_ORDER_INDEX)
  }

  async openChain(
    wiki: string,
    openedBy: string,
    userPrompt?: string,
    requestedBy?: string,
    ticket?: TicketMaterial,
    imports?: readonly string[],
  ): Promise<ChainRecord> {
    assertOpenable(wiki, userPrompt, requestedBy)
    const chain = this.newChainId()
    const createdAt = this.now()
    const stored = [...(imports ?? [])]
    // `on conflict do nothing` plus the row count, rather than catching the unique violation: the
    // refusal is the one the in-memory store gives, and a caught `23505` here could just as well
    // have come from a constraint somebody adds to this table later.
    const res = await this.pool.query(
      `INSERT INTO kb_draft_chain
         (chain, wiki, opened_by, requested_by, user_prompt, ticket, imports, rounds, capped,
          created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, false, $8)
       ON CONFLICT (chain) DO NOTHING`,
      [
        chain,
        wiki,
        openedBy,
        requestedBy ?? null,
        userPrompt ?? null,
        ticket === undefined ? null : JSON.stringify(ticket),
        stored.length === 0 ? null : JSON.stringify(stored),
        createdAt,
      ],
    )
    if (res.rowCount === 0) {
      throw chainIdCollision(chain)
    }
    return {
      chain,
      wiki,
      openedBy,
      ...(requestedBy === undefined ? {} : { requestedBy }),
      ...(userPrompt === undefined ? {} : { userPrompt }),
      ...(ticket === undefined ? {} : { ticket: structuredClone(ticket) }),
      ...(stored.length === 0 ? {} : { imports: stored }),
      rounds: 0,
      capped: false,
      createdAt,
    }
  }

  async chain(chain: string): Promise<ChainRecord | undefined> {
    const row = await this.chainRow(chain)
    return row ? recordOf(row) : undefined
  }

  async chainsOpenedBefore(openedBy: string, before: string): Promise<ChainRecord[]> {
    const res = await this.pool.query(
      `SELECT chain, wiki, opened_by, requested_by, user_prompt, ticket, imports, rounds, capped,
              created_at
       FROM kb_draft_chain WHERE opened_by = $1 AND created_at < $2 ORDER BY created_at`,
      [openedBy, before],
    )
    return (res.rows as ChainRow[]).map(recordOf)
  }

  async put(draft: Draft): Promise<void> {
    // The wiki is read and judged HERE and not left to the foreign key, which only knows whether
    // the chain exists. The binding of a chain to one wiki is the rule, and a caller that broke it
    // has to be told which wiki the chain is bound to (plan 5.1 point 4).
    const row = await this.chainRow(draft.chain)
    if (!row) {
      throw unknownChain(draft.chain)
    }
    if (draft.wiki !== row.wiki) {
      throw chainWikiMismatch(draft.chain, row.wiki, draft.wiki)
    }
    // A draft that is put again MOVES to the end of the order, which is the hole the in-memory
    // store closes in its own `put`: a round that falls back to earlier content produces that
    // content again under the id it already had, and while the entry stayed where it was, `latest`
    // answered an older draft than the one the chain had just produced.
    //
    // `EXCLUDED.put_seq` is what moves it. Column defaults are evaluated while the row is being
    // formed, so the conflicting row carries a FRESH sequence value even though the insert never
    // lands, and the update takes it. The sequence is consumed either way, which costs nothing: it
    // orders, it does not count.
    await this.pool.query(
      `INSERT INTO kb_draft (chain, id, draft)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (chain, id) DO UPDATE
         SET draft = EXCLUDED.draft, put_seq = EXCLUDED.put_seq`,
      [draft.chain, draft.id, JSON.stringify(draft)],
    )
  }

  async get(chain: string, id: string): Promise<Draft | undefined> {
    const res = await this.pool.query('SELECT draft FROM kb_draft WHERE chain = $1 AND id = $2', [
      chain,
      id,
    ])
    return draftOf(res.rows[0])
  }

  async latest(chain: string): Promise<Draft | undefined> {
    const res = await this.pool.query(
      'SELECT draft FROM kb_draft WHERE chain = $1 ORDER BY put_seq DESC LIMIT 1',
      [chain],
    )
    return draftOf(res.rows[0])
  }

  // The chain's whole history, in the order the drafts were produced. NOT on `DraftStorePort`, and
  // present here for the reason `InMemoryDraftStore.drafts` is present there: the specs assert the
  // order through it, and a method on the port is a promise every implementation has to keep.
  async drafts(chain: string): Promise<Draft[]> {
    const res = await this.pool.query(
      'SELECT draft FROM kb_draft WHERE chain = $1 ORDER BY put_seq ASC',
      [chain],
    )
    return res.rows.map((row) => draftOf(row) as Draft)
  }

  // Exactly `cap` rounds, counted in ONE statement: the count rises only while it is below the cap,
  // so two calls that arrive together cannot both read the same number and both spend it. The
  // in-memory store gets that from being one process's map; here it is the `rounds < $2` inside the
  // update, and a round lost to a race is a person's revision quietly taken from them.
  async spendRound(chain: string): Promise<SpendOutcome> {
    const spent = await this.pool.query(
      `UPDATE kb_draft_chain SET rounds = rounds + 1
       WHERE chain = $1 AND rounds < $2
       RETURNING rounds`,
      [chain, this.cap],
    )
    if (spent.rowCount === 1) {
      return { kind: 'spent', rounds: (spent.rows[0] as { rounds: number }).rounds }
    }

    // Nothing was counted, and the two reasons for that are not one answer: a chain nobody opened is
    // refused, a chain at its cap is answered. Which of them it is can only be read off the row, so
    // the row is read rather than inferred from the count.
    const row = await this.chainRow(chain)
    if (!row) {
      throw unknownChain(chain)
    }

    // The flag goes on the LATEST draft, because the draft is what waits for the user
    // (`UC-KNOW-30`), and it is written INTO the stored document rather than beside it: the draft
    // handed out at the capped exit has to be the flagged one, and a `capped` column would be a
    // second place answering the same question.
    const flagged = await this.pool.query(
      `UPDATE kb_draft SET draft = jsonb_set(draft, '{capped}', 'true'::jsonb)
       WHERE chain = $1 AND put_seq = (SELECT max(put_seq) FROM kb_draft WHERE chain = $1)
       RETURNING draft`,
      [chain],
    )
    if (flagged.rowCount === 0) {
      throw chainHasNoDraft(chain, this.cap)
    }
    await this.pool.query('UPDATE kb_draft_chain SET capped = true WHERE chain = $1', [chain])
    return {
      kind: 'capped',
      rounds: row.rounds,
      cap: this.cap,
      draft: draftOf(flagged.rows[0]) as Draft,
    }
  }

  // Ends the chain: the record and, through the cascade, every draft of it. Idempotent, and closing
  // a chain nobody opened is not refused, for the reason the in-memory `close` gives: it only ever
  // REMOVES, so an invented id is granted nothing by it.
  async close(chain: string): Promise<void> {
    await this.pool.query('DELETE FROM kb_draft_chain WHERE chain = $1', [chain])
  }

  private async chainRow(chain: string): Promise<ChainRow | undefined> {
    const res = await this.pool.query(
      `SELECT chain, wiki, opened_by, requested_by, user_prompt, ticket, imports, rounds, capped,
              created_at
       FROM kb_draft_chain WHERE chain = $1`,
      [chain],
    )
    return res.rows[0] as ChainRow | undefined
  }
}

// The same spread as the in-memory store's: a chain with no prompt carries no key at all, because
// `autoApprove` and `review-prompt.ts` both test `userPrompt !== undefined`, and a
// present-but-undefined field is a third state neither of them has.
function recordOf(row: ChainRow): ChainRecord {
  return {
    chain: row.chain,
    wiki: row.wiki,
    openedBy: row.opened_by,
    // `null` is the column's answer for a chain nobody recorded a requester for, including every
    // chain that was open when the column was added, and it has to come back as an ABSENT key: the
    // gate reads the presence of this field, so a `requestedBy: null` would be a requester nobody
    // is and would bind the confirmation to nobody at all.
    ...(row.requested_by === null ? {} : { requestedBy: row.requested_by }),
    ...(row.user_prompt === null ? {} : { userPrompt: row.user_prompt }),
    ...(row.ticket === null ? {} : { ticket: row.ticket }),
    ...(row.imports === null || row.imports === undefined ? {} : { imports: row.imports }),
    rounds: row.rounds,
    capped: row.capped,
    createdAt: new Date(row.created_at).toISOString(),
  }
}

// jsonb comes back parsed, so there is nothing to clone here: the row is this call's own object,
// and no caller can reach what the table holds by editing what it was handed.
function draftOf(row: { draft: Draft } | undefined): Draft | undefined {
  return row ? row.draft : undefined
}
