import { BadRequestException } from '@nestjs/common'
import { z, type ZodType } from 'zod'

// P1 family 1a (docs/superpowers/specs/2026-09-21-request-validation-at-the-nest-boundary-design.md):
// this app installs no global ValidationPipe, so `@Body()`/`@Query()` hand a handler raw
// `JSON.parse` output with nothing behind the TS annotation. That made a wrongly-shaped field a
// `TypeError` a handler threw itself, rendered by Nest as an opaque 500 rather than a 400 naming
// what was wrong.
//
// Every handler in this family authenticates by hand, inline in the method body — there is no
// global auth guard — and at least one of them (`ai-provider.controller.spec.ts`, "setCredential
// authenticates before it looks at the body") is pinned on doing that BEFORE it looks at the body.
// A Nest `PipeTransform` on `@Body()` cannot honour that: Nest resolves every parameter (pipes
// included) before the handler body runs, so a pipe would validate an unauthenticated caller's body
// before `this.auth.authenticate(...)` gets a chance to reject it. `parseBody` is called explicitly
// at the exact point in the handler where a hand-written check used to live.
//
// `scripts/ratchets/validation-coverage.js` counts these calls over time. The pipe form (`ZodValidationPipe`,
// `zodBody`, `zodQuery`) was deleted in WP-41.27: no handler ever adopted it, and `parseBody` is the one
// mechanism.
export function parseBody<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data

  // Name the offending field, never the value: the message must not become a way to fish for what
  // the server received (a field can hold a secret, e.g. a credential body). `path` is empty when
  // the complaint is about the body itself (missing entirely, or not an object at all).
  const issue = result.error.issues[0]
  const field = issue && issue.path.length > 0 ? issue.path.join('.') : '(body)'
  const message = issue?.message ?? 'invalid'
  throw new BadRequestException(`${field}: ${message}`)
}

/**
 * One query parameter's schema, for a value read with `@Query('name')`: what the wrapped schema
 * answers, with its refusals named after the parameter. `parseBody` names a refusal by the issue's
 * path, and a lone query value has no path of its own, so a refused `?hours=500` would read
 * `(body): ...`. Wrapped, it reads `hours: ...`, the shape of every other refusal here. The handler
 * still hands the parameter itself to `parseBody` (`parseBody(HoursQuerySchema, hours)`), the call
 * the validation-coverage ratchet counts.
 */
export function queryParam<T extends ZodType>(name: string, schema: T) {
  return z
    .preprocess((value) => ({ [name]: value }), z.object({ [name]: schema }))
    .transform((wrapped) => wrapped[name] as z.output<T>)
}
