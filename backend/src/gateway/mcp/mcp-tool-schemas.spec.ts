import {
  MAX_SEARCH_LIMIT,
  PK_SUBSET_NOTE,
  descriptionFor,
  inputSchemaFor,
  paramsFor,
  toolsWithSchema,
} from './mcp-tool-schemas'

interface Property {
  type?: string
  enum?: unknown[]
  minLength?: number
  minimum?: number
  maximum?: number
  description?: string
}
interface Schema {
  properties: Record<string, Property>
  required?: string[]
}
const schemaOf = (tool: string) => inputSchemaFor(tool) as unknown as Schema

// **The invariant behind the REVIEW FIX, mechanised over the real table.** The empty string walked
// through `required` on all six required strings, because `required` answers presence and `''` is
// present; the fix is `minLength` on each of them, and a fix spelled once per property is a fix the
// next property will be added without. So: walk every schema this file declares, not a list of names
// copied into the test — a copied list goes stale by making the check pass on FEWER schemas, which is
// the failure mode that cannot be seen from the green tick.
describe('the required-string contract', () => {
  it('declares every required string non-blank, or leaves it to a closed enum', () => {
    const checked: string[] = []
    const unguarded: string[] = []
    for (const tool of toolsWithSchema()) {
      const schema = schemaOf(tool)
      for (const key of schema.required ?? []) {
        const property = schema.properties[key]
        if (property?.type !== 'string') continue
        checked.push(`${tool}.${key}`)
        // An enum is the stricter statement of the same thing: `''` is not a member.
        if (property.enum === undefined && property.minLength !== 1)
          unguarded.push(`${tool}.${key}`)
      }
    }
    expect(unguarded).toEqual([])
    // Not a vacuous pass: the walk has to have SEEN the six properties the measurement named, so an
    // empty table or a `continue` that skipped everything cannot make the assertion above green.
    expect(checked).toEqual([
      'kb.search.q',
      'kb.read.documentId',
      'kb.document.prompt',
      // WP-41.19: the feedback tool names the draft by its pair and says what should change.
      'kb.document.feedback.chain',
      'kb.document.feedback.draftId',
      'kb.document.feedback.prompt',
      'prompt.read.entry_point',
      'docs.route.task',
      'docs.route.repo',
      'docs.read.source',
      'docs.read.path',
      // WP-39.7, and guarded both ways: `intent` by a closed enum, `project` by minLength.
      'session.intent.intent',
      'session.intent.project',
      // WP-41.27: the erpnext relay tools.
      'erpnext.relay.read.id',
      'erpnext.relay.update.id',
      'erpnext.relay.advance.id',
      'erpnext.relay.advance.to',
      'erpnext.thread.post.id',
      'erpnext.thread.post.text',
      'gitlab.mr.read.project',
      'gitlab.mr.read.iid',
      'gitlab.mr.comment.project',
      'gitlab.mr.comment.iid',
      'gitlab.mr.comment.note',
    ])
  })

  // `minLength` in this file set means "not blank" and is enforced on the TRIMMED value
  // (mcp-arg-validation.ts, where the keyword is typed `1` for the same reason). A schema writing 3
  // would be read as 1 and reported as "must not be blank" — a validator silently ignoring the
  // keyword you just wrote, which the validator's own header calls worse than no validator.
  it('uses minLength only as the not-blank flag, never as a length bound', () => {
    const values = toolsWithSchema().flatMap((tool) =>
      Object.entries(schemaOf(tool).properties)
        .filter(([, p]) => p.minLength !== undefined)
        .map(([key, p]) => `${tool}.${key}=${p.minLength}`),
    )
    expect(values).toEqual([
      'kb.search.q=1',
      'kb.read.documentId=1',
      'kb.document.prompt=1',
      'kb.document.feedback.chain=1',
      'kb.document.feedback.draftId=1',
      'kb.document.feedback.prompt=1',
      'prompt.read.entry_point=1',
      'docs.route.repo=1',
      'docs.read.source=1',
      'docs.read.path=1',
      // WP-39.7. `intent` is absent from this list on purpose: a closed enum is the stricter
      // statement of not-blank, so it declares no minLength at all.
      'session.intent.project=1',
      'session.intent.sessionId=1',
      'erpnext.relay.read.id=1',
      'erpnext.relay.update.id=1',
      'erpnext.relay.advance.id=1',
      'erpnext.thread.post.id=1',
      'erpnext.thread.post.text=1',
      'gitlab.mr.read.project=1',
      'gitlab.mr.read.iid=1',
      'gitlab.mr.comment.project=1',
      'gitlab.mr.comment.iid=1',
      'gitlab.mr.comment.note=1',
    ])
  })
})

describe('inputSchemaFor', () => {
  it('describes kb.search', () => {
    const s = inputSchemaFor('kb.search') as any
    expect(s.type).toBe('object')
    expect(Object.keys(s.properties)).toEqual(['q', 'limit'])
    expect(s.required).toEqual(['q'])
  })

  // BOTH ends of `limit`, in the object the client is handed: the maximum is not merely enforced,
  // it is advertised, so a client can see the bound before it sends a call that will be refused.
  // Measured before it existed: `limit: 1e9` and `Number.MAX_SAFE_INTEGER` passed validation.
  it('bounds kb.search limit at both ends, in the schema the client reads', () => {
    const limit = schemaOf('kb.search').properties.limit
    expect({ minimum: limit.minimum, maximum: limit.maximum }).toEqual({
      minimum: 1,
      maximum: MAX_SEARCH_LIMIT,
    })
    expect(limit.description).toContain(String(MAX_SEARCH_LIMIT))
  })

  it('describes kb.read as the fetch half of search+fetch', () => {
    const s = inputSchemaFor('kb.read') as any
    // `revision` is the third and it is OPTIONAL: naming it never refuses, it only asks whether the
    // passage moved since the caller read it (WP-39.7).
    expect(Object.keys(s.properties)).toEqual(['documentId', 'anchor', 'revision'])
    expect(s.required).toEqual(['documentId'])
  })

  // `WP-40.5`. The removal of `UC-DOCAG-5` takes two calls, and the second one has to name the run
  // whose report it acknowledges. A field the schema does not advertise is a field no client sends,
  // so leaving `run` out of this table is what makes the second call unreachable over MCP however
  // well the handler behind it reads the argument.
  it('advertises the run a second removal call continues, beside the report it acknowledges', () => {
    const s = schemaOf('kb.document')
    expect(Object.keys(s.properties)).toEqual([
      'prompt',
      'verdict',
      'supplied',
      'needsCodeAnalysis',
      'acknowledgedReport',
      'acknowledgedAnswer',
      'run',
    ])
    expect(s.properties.run.type).toBe('string')
    // Optional, and deliberately without `minLength`: the handler reads `''` as "no run named", so
    // an empty value means what an omitted property means and refusing it here would make this edge
    // stricter than the lane it fronts.
    expect(s.required).toEqual(['prompt'])
    expect(s.properties.run.minLength).toBeUndefined()
  })

  // The MCP lane behind the HTTP lane, in the table a client reads. Both HTTP routes take this flag
  // and this schema declared it nowhere, so the "documented plus too-thin" row could not be asked
  // for the code over MCP at all: a field no client is told about is a field no client sends, and
  // this lane has no feedback tool to ask for the read on a second round either.
  it('declares the code-analysis flag the HTTP routes take, typed so a non-boolean is refused', () => {
    const flag = schemaOf('kb.document').properties.needsCodeAnalysis
    expect(flag.type).toBe('boolean')
    expect(flag.description).toMatch(/too thin/)
    // Optional: absent is what every caller had before the field existed, and the row then decides
    // for itself.
    expect(schemaOf('kb.document').required).not.toContain('needsCodeAnalysis')
  })

  // The session rule belongs to the contract and not only to the handler that enforces it: every
  // caller of this transport is one principal, so a client refused for naming another session's run
  // has no way to tell that from a bug unless the description says so.
  it('says in the run description that only the signed-in person who opened a run may continue it', () => {
    const run = schemaOf('kb.document').properties.run
    expect(run.description).toMatch(/person who opened/)
    expect(run.description).toMatch(/documented/)
  })

  // The second two-call shape, advertised at last. An answered outcome ends with an offer to
  // document what it just answered, and taking that offer up is naming the run AND this id; the
  // service refuses a follow-up that names only the run, because every follow-up on an answered run
  // names the run. A field no client is told about is a field no client sends, so the acceptance
  // was unreachable over this transport however well the handler read the argument.
  it('advertises the answer an acceptance names, beside the run it came from', () => {
    const answer = schemaOf('kb.document').properties.acknowledgedAnswer
    expect(answer.type).toBe('string')
    expect(answer.description).toMatch(/answerId/)
    // Optional, and without `minLength` like the strings beside it: the handler reads `''` as "no
    // answer named", so an empty value means what an omitted property means.
    expect(schemaOf('kb.document').required).not.toContain('acknowledgedAnswer')
    expect(answer.minLength).toBeUndefined()
  })

  // The description used to lead a client into the one shape the service refuses: "from the runId
  // of a previous answer. Omit it to start a new request" reads as "name the run and say yes", and
  // that is precisely the acceptance nothing can tell from a second question.
  it('no longer offers the run id alone as the way to accept an answer', () => {
    const run = schemaOf('kb.document').properties.run
    expect(run.description).toMatch(/acknowledgedAnswer/)
    expect(run.description).not.toMatch(/from the runId of a previous answer/)
  })

  it('makes repo mandatory on docs.route and task a closed enum (Q1)', () => {
    const s = inputSchemaFor('docs.route') as any
    expect(s.required).toEqual(expect.arrayContaining(['task', 'repo']))
    expect(s.properties.task.enum).toContain('edit-code')
    expect(s.properties.task.enum).not.toContain('vibes')
  })

  // Human ruling 2026-08-04: `prompt.read` is admitted to tools/list (DESIGN-0023 names it the
  // gateway face for "agents over MCP"), and admitting it WITHOUT a schema would reintroduce the
  // permissive `{properties:{}}` fallback the axis ruling exists to remove. Note the gateway-level
  // gap this does not close: prompt-resource.ts:28-31's str() answers a missing entry_point with
  // '' rather than refusing, so at that layer an empty lookup is still indistinguishable from a
  // real one — this schema only catches it at the MCP edge, and only because `required` and
  // `minLength` are BOTH declared: `required` alone admitted the very value it was written to stop
  // (measured, `{"entry_point": ""}` reached the gateway).
  it('makes prompt.read introspectable: entry_point required and non-blank, locale a closed enum', () => {
    const s = inputSchemaFor('prompt.read') as any
    expect(Object.keys(s.properties)).toEqual(['entry_point', 'locale'])
    expect(s.required).toEqual(['entry_point'])
    expect(s.properties.entry_point.minLength).toBe(1)
    expect(s.properties.locale.enum).toEqual(['en', 'zh', 'de'])
  })

  it('falls back to a permissive object for a tool it has no schema for', () => {
    expect(inputSchemaFor('erpnext.relay.create')).toEqual({ type: 'object', properties: {} })
  })

  it('hands out a copy, so a client-facing schema cannot be mutated in place', () => {
    const first = inputSchemaFor('kb.search') as any
    first.required = ['tampered']
    expect((inputSchemaFor('kb.search') as any).required).toEqual(['q'])
  })
})

describe('descriptionFor', () => {
  it('warns on the docs axis that MCP sees a documents-only subset of pk (§7.5)', () => {
    const d = descriptionFor('docs', 'Some gateway title')
    expect(d).toContain('Some gateway title')
    expect(d).toContain('documents-only subset')
    expect(d).toContain('pk:research')
    expect(d).toContain('skills')
  })

  it('names what cannot travel over the protocol, not just that something cannot', () => {
    expect(PK_SUBSET_NOTE).toMatch(/guidelines/)
    expect(PK_SUBSET_NOTE).toMatch(/filesystem/)
  })

  // Both other exposed axes, not just one: the caveat is about pk, and pk arrives on `docs` alone.
  it('leaves a non-docs axis description as the gateway wrote it', () => {
    expect(descriptionFor('kb', 'Unified hybrid KB search')).toBe('Unified hybrid KB search')
    expect(descriptionFor('prompt', 'Resolve a capability prompt')).toBe(
      'Resolve a capability prompt',
    )
  })
})

// `paramsFor` is the SAME table read a second way: the agent SPI needs to know what a tool declares
// so it can build that tool's arguments out of the run instead of forwarding the run wholesale
// (see core/registry/spi.ts). Reading the schemas rather than keeping a parallel list is the whole
// point — a hand-kept copy would go stale exactly when a tool is added, and go stale silently.
describe('paramsFor', () => {
  it('flattens a declared schema into the arguments an agent can fill', () => {
    expect(paramsFor('kb.search')).toEqual([
      { name: 'q', required: true, type: 'string', fromRunText: true },
      { name: 'limit', required: false, type: 'integer' },
    ])
  })

  it('marks only the contract-designated argument as one the run text may fill', () => {
    // Every one of these is a required string, which is exactly why the type cannot decide it: a
    // ticket body is not a document id, a repository or a path.
    const notFromText = [
      ...paramsFor('kb.read')!,
      ...paramsFor('docs.route')!,
      ...paramsFor('docs.read')!,
      ...paramsFor('prompt.read')!,
    ]
    expect(notFromText.filter((p) => p.fromRunText)).toEqual([])
  })

  it('answers undefined for a tool with no declared contract, which is not the same as no arguments', () => {
    // `undefined` = nothing to project onto (the mock relays read the run input directly);
    // `[]` = a contract that declares no arguments. walkToolset treats them differently.
    expect(paramsFor('erpnext.relay.create')).toBeUndefined()
    expect(paramsFor('docs.sources')).toEqual([])
  })

  it('keeps the run-text marker out of the schema the client is handed', () => {
    // It is OUR annotation, not part of the contract a client agreed to. The protocol surface must be
    // byte-identical with and without it.
    const q = (schemaOf('kb.search').properties.q ?? {}) as Record<string, unknown>
    expect(Object.keys(q).sort()).toEqual(['description', 'minLength', 'type'])
    expect(JSON.stringify(inputSchemaFor('kb.search'))).not.toContain('RunText')
  })
})
