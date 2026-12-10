import { inputSchemaFor } from './mcp-tool-schemas'

// Argument validation at the MCP tool boundary, against **the schema the client was handed in
// `tools/list`** — the same object, from the same function, so the contract advertised and the
// contract enforced cannot drift apart.
//
// Why this exists (Task 5, requirement F). Three kb.search inputs were measured returning
// `{hits: 0}` with NO `degraded` field: `limit <= 0` (hybridSearchCandidates answers [] and the
// toolset's num() passes any finite number through), a missing `q` (str() turns it into a blank
// query), and a non-string `q`. Each of those is a caller or protocol bug wearing the exact shape of
// a trustworthy "the knowledge base does not say" — design §6.1's worst failure mode, produced by
// our own front door. A refusal is the fix: loud, attributable to the caller, impossible to mistake
// for an answer.
//
// The review round found the same fix applied to only one side of the case split it created: absent
// and `null` were refused, `''` and `'   '` were not, on every required string of every tool. Both
// ends of `limit` are now bounded for the same reason the low end was. The rule this file is trying
// to keep: a value that cannot produce a real lookup is refused whatever spelling it arrives in.
//
// Deliberately a small hand-written subset of JSON Schema rather than a validator dependency: these
// schemas are ours, hand-written, and use exactly the keywords below. Pulling in ajv (or authoring
// zod shapes, which the whole file set exists to avoid) to check a handful of keywords would be a
// large surface for a small job. If a schema here ever needs `oneOf`/`$ref`/nested objects, replace
// this with a real validator rather than growing it — a validator that silently ignores the keyword you
// just wrote is worse than none.
//
// WHERE IT IS APPLIED (corrected): `ToolGatewayService.invoke` — the one front door BOTH transports
// and the agent SPI go through. It used to be called from the MCP transport alone, which left
// `POST /api/gateway/invoke` and every agent tool call reaching kb.search with a blank `q` and
// getting the empty answer this file was written to stop. The MCP transport still calls it too, one
// step earlier, because it owes the client a protocol-level `isError` instead of an exception; the
// two agree by construction — same function, same schemas.
//
// It lives under `mcp/` because the schemas it enforces ARE the ones `tools/list` advertises; that is
// the contract this validator exists to keep honest, not a statement about who may call it.
type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'

interface PropertySchema {
  type?: JsonType
  enum?: unknown[]
  minimum?: number
  maximum?: number
  // **1 and only 1**, hence the literal type: in this file `minLength` means "not blank" and nothing
  // else, and it is checked against the TRIMMED value (see below). A real character-count bound would
  // need the real validator this file's header tells you to reach for instead of growing this one, so
  // the keyword is deliberately not general — and `mcp-tool-schemas.spec.ts` walks every declared
  // schema to keep the table from writing a value this reading would silently misreport.
  minLength?: 1
}

// `input` is typed as a record, but it is whatever the transport parsed: a JSON array, a string or
// `null` reaches here as `ctx.input` from any caller that did not check it. Every schema here is an
// object schema, so anything else is refused with an attributable error rather than a TypeError
// from the property loop below (or, for a tool with no schema, a malformed value reaching it).
export function validateToolInput(toolName: string, input: unknown): string[] {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return [`${toolName}: arguments must be an object`]
  }
  return validateObject(toolName, input as Record<string, unknown>)
}

function validateObject(toolName: string, input: Record<string, unknown>): string[] {
  const schema = inputSchemaFor(toolName) as {
    properties?: Record<string, PropertySchema>
    required?: string[]
  }
  const properties = schema.properties ?? {}
  const errors: string[] = []
  const fail = (message: string) => errors.push(`${toolName}: ${message}`)

  for (const key of schema.required ?? []) {
    if (input[key] === undefined || input[key] === null) {
      fail(`"${key}" is required`)
    }
  }

  for (const [key, property] of Object.entries(properties)) {
    const value = input[key]
    // An absent optional property is not a problem; an absent REQUIRED one was already reported
    // above, and reporting it twice under two different words would be noise.
    if (value === undefined || value === null) continue

    const problem = propertyProblem(key, property, value)
    if (problem) fail(problem)
  }

  return errors
}

// The first problem with one present property's value, or null. One error per property: each check
// presumes the ones before it passed.
function propertyProblem(key: string, property: PropertySchema, value: unknown): string | null {
  // A wrong-typed value cannot meaningfully be enum- or range-checked.
  if (property.type && !isType(value, property.type)) {
    return `"${key}" must be ${article(property.type)}`
  }
  if (property.enum && !property.enum.includes(value)) {
    return `"${key}" must be one of ${property.enum.join(', ')}`
  }
  // **The present-but-empty half of the required check** (REVIEW FIX). `required` above answers
  // presence, and `''` is present — so `{"q": ""}` and `{"q": "   "}` were measured walking through
  // the guard that catches their twin `{"q": null}`, reaching kb.search, and coming back as
  // `{hits: []}` with no `degraded`. Reported here rather than in the loop above so a blank value
  // gets ONE error naming what is wrong with it, instead of "is required" for a property the caller
  // can plainly see they sent.
  //
  // Trimmed, so whitespace-only is refused with the empty string. That is a step beyond the letter
  // of `minLength` and it is the same step every consumer of these values takes (`q` is trimmed by
  // KbSearchService before it is used at all; ids and paths are compared against values that carry
  // no spaces), so admitting `'   '` here would only move the empty answer one layer down.
  // mcp-tool-schemas.ts records the per-field decision, including the fields that deliberately
  // carry no `minLength`.
  // Checked on the runtime type, not cast: `type` is optional in this subset, so a schema that
  // writes `minLength` without `type: 'string'` would otherwise send a number down `.trim()`.
  if (property.minLength !== undefined) {
    if (typeof value !== 'string') {
      return `"${key}" must be a string`
    }
    if (value.trim().length < property.minLength) {
      return `"${key}" must not be blank`
    }
  }
  if (property.minimum !== undefined && (value as number) < property.minimum) {
    return `"${key}" must be >= ${property.minimum}`
  }
  if (property.maximum !== undefined && (value as number) > property.maximum) {
    return `"${key}" must be <= ${property.maximum}`
  }
  return null
}

function isType(value: unknown, type: JsonType): boolean {
  switch (type) {
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && !Array.isArray(value)
    default:
      return typeof value === type
  }
}

function article(type: JsonType): string {
  return type === 'integer' || type === 'object' || type === 'array' ? `an ${type}` : `a ${type}`
}
