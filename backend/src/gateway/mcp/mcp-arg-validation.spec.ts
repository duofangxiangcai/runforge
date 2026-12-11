import { validateToolInput } from './mcp-arg-validation'
import * as schemas from './mcp-tool-schemas'
import { MAX_SEARCH_LIMIT } from './mcp-tool-schemas'

describe('validateToolInput', () => {
  it('accepts a well-formed kb.search call', () => {
    expect(validateToolInput('kb.search', { q: 'sepa', limit: 5 })).toEqual([])
    expect(validateToolInput('kb.search', { q: 'sepa' })).toEqual([])
  })

  // Task 5 measured all three of these returning `{hits: 0}` with NO degraded field — i.e. an
  // unattended harness reads a caller/protocol bug as "the knowledge base has nothing on this",
  // which is design §6.1's worst failure mode arriving through the front door.
  it('refuses a missing q instead of running the blank query the toolset would build', () => {
    expect(validateToolInput('kb.search', {})).toEqual(['kb.search: "q" is required'])
  })

  it('refuses a non-string q', () => {
    expect(validateToolInput('kb.search', { q: 42 })).toEqual(['kb.search: "q" must be a string'])
  })

  // **`null` is not a value for a required property**, and over JSON-RPC that is not a hypothetical:
  // `null` is a first-class JSON value, `{"q": null}` is what a client with an unset variable sends,
  // and `arguments` arrives as parsed JSON with the null intact. The review found the `|| null` half
  // of the required check surviving every mutation — deliberate code with zero coverage.
  //
  // What it costs when it is missing, traced end to end: `{"q": null}` satisfies `required`, then the
  // property loop skips a null value without type-checking it, `gateway.invoke` runs, and
  // kb-toolset's `str(input, 'q')` turns a non-string into `''` — a BLANK QUERY answered with
  // `{hits: 0}` and no `degraded` field. An unattended harness reads that as "the knowledge base has
  // nothing on this" and carries on. It is design §6.1's worst failure mode, produced by the front
  // door, and it is verbatim the thing this file exists to prevent.
  it('refuses an explicit null for a required property, not just an absent one', () => {
    expect(validateToolInput('kb.search', { q: null })).toEqual(['kb.search: "q" is required'])
    expect(validateToolInput('docs.route', { task: 'commit', repo: null })).toEqual([
      'docs.route: "repo" is required',
    ])
    expect(validateToolInput('prompt.read', { entry_point: null })).toEqual([
      'prompt.read: "entry_point" is required',
    ])
  })

  // The other half of the same hole, and the reason the null case above reaches a blank query rather
  // than a type error: the property loop treats null as absent. That is the RIGHT reading for an
  // OPTIONAL property — kb-toolset's `num()` also reads a null `limit` as "unset" and applies the
  // default, so refusing here would make this validator stricter than the code behind it — but it
  // must not double as a way past `required`, which is what the test above pins.
  it('reads a null optional property as unset, exactly as the toolset behind it does', () => {
    expect(validateToolInput('kb.search', { q: 'sepa', limit: null })).toEqual([])
    expect(validateToolInput('kb.read', { documentId: 'doc-1', anchor: null })).toEqual([])
    // And an absent optional is still not type-checked into a spurious error.
    expect(validateToolInput('kb.search', { q: 'sepa', limit: undefined })).toEqual([])
  })

  // **The empty twin of the null case** (REVIEW FIX). `required` answers presence, and `''` is
  // present — so the guard written to refuse `{"q": null}` was measured passing `{"q": ""}` and
  // `{"q": "   "}` straight through, on EVERY required string of EVERY tool:
  //
  //   kb.search  {"q":""}                     -> []   (no error, no refusal)
  //   kb.search  {"q":"   "}                  -> []
  //   kb.read    {"documentId":""}            -> []
  //   prompt.read{"entry_point":""}           -> []
  //   docs.route {"task":"commit","repo":""}  -> []
  //   docs.read  {"source":"","path":""}      -> []
  //   kb.search  {"q":null}  -> ['kb.search: "q" is required']   <- only the null twin was caught
  //
  // Driven over the whole required-string surface rather than over `q`, because "the fix applied to
  // one side of the split" is precisely what produced this: a table with one row would prove nothing
  // about the other five. The expected messages are written out, so a validator that reported only
  // the null case, or reported nothing for whitespace, cannot make this green.
  it.each([
    ['kb.search', { q: '' }, ['kb.search: "q" must not be blank']],
    ['kb.search', { q: '   ' }, ['kb.search: "q" must not be blank']],
    ['kb.search', { q: '\t\n' }, ['kb.search: "q" must not be blank']],
    ['kb.read', { documentId: '' }, ['kb.read: "documentId" must not be blank']],
    ['kb.read', { documentId: '  ' }, ['kb.read: "documentId" must not be blank']],
    ['prompt.read', { entry_point: '' }, ['prompt.read: "entry_point" must not be blank']],
    ['prompt.read', { entry_point: ' ' }, ['prompt.read: "entry_point" must not be blank']],
    ['docs.route', { task: 'commit', repo: '' }, ['docs.route: "repo" must not be blank']],
    ['docs.route', { task: 'commit', repo: '  ' }, ['docs.route: "repo" must not be blank']],
    [
      'docs.read',
      { source: '', path: '' },
      ['docs.read: "source" must not be blank', 'docs.read: "path" must not be blank'],
    ],
    ['docs.read', { source: 'spec', path: '   ' }, ['docs.read: "path" must not be blank']],
  ])('refuses a blank required string on %s (%j)', (tool, input, expected) => {
    expect(validateToolInput(tool, input)).toEqual(expected)
  })

  // The blank value is reported ONCE, and as what it is. Saying "is required" about a property the
  // caller can see they sent would send them looking for a serialisation bug; saying both would be
  // the double-reporting the property loop already avoids for an absent required property.
  it('names a blank value rather than calling it absent, and says it once', () => {
    expect(validateToolInput('kb.search', { q: '' })).toHaveLength(1)
    expect(validateToolInput('kb.search', { q: '' })).not.toContain('kb.search: "q" is required')
  })

  // `task` is enum-constrained and deliberately carries NO minLength: the enum already refuses '',
  // and declaring both would report one mistake under two different words.
  it('leaves an enum property to its enum, blank included', () => {
    expect(
      validateToolInput('docs.route', { task: '', repo: 'workbench-demo/ai-workbench' }),
    ).toEqual([expect.stringContaining('"task" must be one of')])
    expect(
      validateToolInput('docs.route', { task: '', repo: 'workbench-demo/ai-workbench' }),
    ).toHaveLength(1)
  })

  // The other deliberate half of the same decision: an OPTIONAL string whose service reads a falsy
  // value as "unset" must not be refused here, or this edge becomes stricter than the code behind it
  // — the mirror image of the bug above. `docs.route` does `input.source ? [require(source)] : all`,
  // and an empty anchor is "the whole document".
  it('leaves a blank OPTIONAL string alone, exactly as the service behind it does', () => {
    expect(validateToolInput('kb.read', { documentId: 'doc-1', anchor: '' })).toEqual([])
    expect(validateToolInput('docs.route', { task: 'commit', repo: 'r', source: '' })).toEqual([])
    expect(validateToolInput('docs.route', { task: 'commit', repo: 'r', language: '' })).toEqual([])
  })

  it('refuses the limits that silently produce an empty hit list', () => {
    // hybridSearchCandidates returns [] for limit <= 0 and kb-toolset's num() passes any finite
    // number straight through, so 0 and -3 both look exactly like "nothing indexed".
    expect(validateToolInput('kb.search', { q: 'sepa', limit: 0 })).toEqual([
      'kb.search: "limit" must be >= 1',
    ])
    expect(validateToolInput('kb.search', { q: 'sepa', limit: -3 })).toEqual([
      'kb.search: "limit" must be >= 1',
    ])
  })

  // The OTHER end of the same axis (REVIEW FIX). `minimum: 1` was declared and no `maximum` was:
  // measured, `limit: 1e9` and `Number.MAX_SAFE_INTEGER` both passed validation on an endpoint that
  // is unauthenticated by the §6 ruling, and `limit` is one of the two values a caller controls into
  // KbSearchService's uncapped, un-evicted result cache.
  it.each([31, 1e9, Number.MAX_SAFE_INTEGER])('refuses limit %p, above the declared pool', (n) => {
    expect(validateToolInput('kb.search', { q: 'sepa', limit: n })).toEqual([
      `kb.search: "limit" must be <= ${MAX_SEARCH_LIMIT}`,
    ])
  })

  // Both sides of the boundary, so a bound that moved (or a `>` that became a `>=`) reddens here
  // rather than being consistent with whatever the code now says.
  it('accepts the maximum itself, and only stops one past it', () => {
    expect(validateToolInput('kb.search', { q: 'sepa', limit: MAX_SEARCH_LIMIT })).toEqual([])
    expect(validateToolInput('kb.search', { q: 'sepa', limit: MAX_SEARCH_LIMIT + 1 })).toEqual([
      `kb.search: "limit" must be <= ${MAX_SEARCH_LIMIT}`,
    ])
    expect(MAX_SEARCH_LIMIT).toBe(30)
  })

  it('refuses a fractional or non-numeric limit', () => {
    expect(validateToolInput('kb.search', { q: 'sepa', limit: 2.5 })).toEqual([
      'kb.search: "limit" must be an integer',
    ])
    expect(validateToolInput('kb.search', { q: 'sepa', limit: '5' })).toEqual([
      'kb.search: "limit" must be an integer',
    ])
  })

  it('reports every problem at once, so a caller fixes one round trip instead of three', () => {
    expect(validateToolInput('kb.search', { limit: 0 })).toEqual([
      'kb.search: "q" is required',
      'kb.search: "limit" must be >= 1',
    ])
  })

  it('holds docs.route to its closed task enum', () => {
    expect(
      validateToolInput('docs.route', { task: 'commit', repo: 'workbench-demo/ai-workbench' }),
    ).toEqual([])
    expect(
      validateToolInput('docs.route', { task: 'vibes', repo: 'workbench-demo/ai-workbench' }),
    ).toEqual([expect.stringContaining('"task" must be one of')])
    expect(validateToolInput('docs.route', { task: 'commit' })).toEqual([
      'docs.route: "repo" is required',
    ])
  })

  it('holds prompt.read to its entry point and locale enum', () => {
    expect(validateToolInput('prompt.read', { entry_point: 'commit' })).toEqual([])
    expect(validateToolInput('prompt.read', { entry_point: 'commit', locale: 'de' })).toEqual([])
    expect(validateToolInput('prompt.read', {})).toEqual(['prompt.read: "entry_point" is required'])
    expect(validateToolInput('prompt.read', { entry_point: 'commit', locale: 'fr' })).toEqual([
      expect.stringContaining('"locale" must be one of'),
    ])
  })

  // An absent optional property is not an error — only a present one of the wrong shape is.
  it('leaves an omitted optional property alone', () => {
    expect(validateToolInput('kb.read', { documentId: 'doc-1' })).toEqual([])
    expect(validateToolInput('kb.read', { documentId: 'doc-1', anchor: 1 })).toEqual([
      'kb.read: "anchor" must be a string',
    ])
  })

  // The permissive fallback schema declares no properties and no required list, so it constrains
  // nothing — a tool this file has no schema for must not become unreachable.
  it('accepts anything for a tool with no declared schema', () => {
    expect(validateToolInput('erpnext.relay.create', { whatever: true })).toEqual([])
    expect(validateToolInput('no.such.tool', {})).toEqual([])
  })

  // Unknown properties are NOT rejected: JSON Schema's default is open, the declared schemas do not
  // set additionalProperties, and refusing here would make this validator stricter than the contract
  // the client was handed in tools/list.
  it('ignores properties the schema does not declare', () => {
    expect(validateToolInput('kb.search', { q: 'sepa', unexpected: 1 })).toEqual([])
  })
})

describe('erpnext relay tools', () => {
  it('requires an id and refuses an unknown advance target', () => {
    expect(validateToolInput('erpnext.relay.read', {})).not.toEqual([])
    expect(validateToolInput('erpnext.relay.read', { id: '  ' })).not.toEqual([])
    expect(validateToolInput('erpnext.relay.advance', { id: '7' })).not.toEqual([])
    expect(validateToolInput('erpnext.relay.advance', { id: '7', to: 'Open' })).not.toEqual([])
    expect(validateToolInput('erpnext.relay.advance', { id: '7', to: 'Accepted' })).toEqual([])
  })

  it('requires a comment text and accepts the optional search filters', () => {
    expect(validateToolInput('erpnext.thread.post', { id: '7' })).not.toEqual([])
    expect(validateToolInput('erpnext.thread.post', { id: '7', text: 'hi' })).toEqual([])
    expect(
      validateToolInput('erpnext.relay.search', { status: 'Open', open: true, fresh: true }),
    ).toEqual([])
    expect(validateToolInput('erpnext.relay.search', { status: 'Bogus' })).not.toEqual([])
    expect(validateToolInput('erpnext.relay.search', { source: 'jira' })).toEqual([])
    expect(validateToolInput('erpnext.relay.search', { source: 'gitlab' })).not.toEqual([])
  })
})

describe('validateToolInput on a malformed argument value', () => {
  afterEach(() => jest.restoreAllMocks())

  // Every caller coalesces to `{}` today, but the transport hands over whatever it parsed: an array,
  // a string or null used to throw a TypeError (or, for a tool with no schema, reach the handler).
  it('refuses arguments that are not an object, schema or not', () => {
    for (const input of [null, 'q', 42, ['q']]) {
      expect(validateToolInput('kb.search', input)).toEqual([
        'kb.search: arguments must be an object',
      ])
      expect(validateToolInput('no.such.tool', input)).toEqual([
        'no.such.tool: arguments must be an object',
      ])
    }
  })

  // `type` is optional in this subset, so a schema writing `minLength` alone used to send a number
  // down `.trim()` and throw out of the boundary instead of reporting it.
  it('reports a non-string under a minLength that declares no type', () => {
    jest
      .spyOn(schemas, 'inputSchemaFor')
      .mockReturnValue({ type: 'object', properties: { id: { minLength: 1 } } })
    expect(validateToolInput('untyped', { id: 7 })).toEqual(['untyped: "id" must be a string'])
    expect(validateToolInput('untyped', { id: ' ' })).toEqual(['untyped: "id" must not be blank'])
  })
})
