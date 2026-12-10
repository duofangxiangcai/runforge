import { BadRequestException, Body, Controller, Headers, Post } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { SessionResolutionService } from './session-resolution.service'
import { z } from 'zod'
import { parseBody } from '../core/http/zod-validation.pipe'
import { OBSERVATION_EVENTS, SessionTelemetry } from './session-telemetry'
import { VOCABULARY } from './intent-vocabulary'
import { TOOL_CLASSES } from './session-rules'
import { Access } from '../core/governance/access.decorator'

// The route the session hooks call. `WP-39.7`.
//
// **One route, not two.** The intent call is a GATEWAY TOOL and lives in `session-toolset.ts`,
// because its caller is the agent: the plan source says "Before Claude Code works, it declares an
// intent … and calls the AI-workbench with it", and a hook cannot declare an intent because it does
// not know what the session is about to do. This route is the mirror image — it needs `cwd` and
// `session_id`, which the hook has and the agent does not.
//
// Both are authenticated with a WORKBENCH bearer and nothing else. The hook holds no credential of
// its own for the wiki (`UC-KNOW-9`): the wiki credential stays on this side, and a token that
// reached a developer machine would be one an operator has to rotate on every machine that runs a
// session.
//
// It does not write to the knowledge base, so it does not register on the bounded-write allow-list
// that `kb.module.ts` maintains — that list gates writes, and an entry for a read would claim a
// permission it does not need.

interface ResolveBody {
  sessionId?: string
  originUrl?: string
}

// Present, non-blank, and trimmed on the way out, like `requireString` below.
const RequiredString = z.string({ error: 'is required' }).trim().min(1, { error: 'is required' })

const RevisionBodySchema = z.object({ sessionId: RequiredString, originUrl: RequiredString })

const ObserveBodySchema = z
  .object({
    sessionId: RequiredString,
    event: z.enum(OBSERVATION_EVENTS, { error: `must be one of ${OBSERVATION_EVENTS.join(', ')}` }),
    layer: z
      .unknown()
      .transform((v) => optionalString(v, 20))
      .optional(),
    detail: z
      .unknown()
      .transform((v) => optionalString(v, 200))
      .optional(),
    // `tool.mix` only, and required there: a mix without its intent belongs to nobody.
    intent: z
      .string()
      .refine((v) => VOCABULARY.includes(v), { error: `must be one of ${VOCABULARY.join(', ')}` })
      .optional(),
    mix: z.partialRecord(z.enum(TOOL_CLASSES), z.number().int().nonnegative()).optional(),
  })
  .refine(
    (body) => body.event !== 'tool.mix' || (body.intent !== undefined && body.mix !== undefined),
    {
      error: 'tool.mix needs intent and mix',
    },
  )

@Controller('harness/session')
export class SessionController {
  constructor(
    private readonly auth: AuthService,
    private readonly resolution: SessionResolutionService,
    private readonly telemetry: SessionTelemetry,
  ) {}

  /**
   * One project resolution per session, with the content of its memory pages in one response: L1
   * alone, or L1 and L2; never L2 without L1.
   *
   * Both session-start hooks call this and the second gets the first one's answer, which is what
   * makes "one resolution per session" a property of this server rather than a race the client has
   * to win (`UC-KNOW-13`).
   */
  @Access('authenticated')
  @Post('resolve')
  async resolve(@Body() body: ResolveBody, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const sessionId = requireString(body?.sessionId, 'sessionId')
    const originUrl = requireString(body?.originUrl, 'originUrl')
    // The identity is USED, not merely checked: every other read of this store narrows by who is
    // asking, and a route that authenticated and then discarded the answer would be the one place
    // that does not.
    const answer = await this.resolution.resolve(sessionId, originUrl, identity.username)
    // Audited like its neighbour `GET /api/kb/memory`, and for the same reason: this route serves
    // the verbatim content of the memory pages, so a read of it is a read of the knowledge base.
    this.telemetry.record('session.resolve', identity.username, sessionId, {
      project: answer.project ?? undefined,
      documented: answer.documented,
      degraded: answer.degraded,
      pages: answer.pages.length,
    })
    return answer
  }

  /**
   * The revisions of the session's memory pages, without their text. The per-message hook compares
   * these with the ones it holds and speaks only when one differs (`UC-KNOW-16`). Not audited: it
   * fires on every prompt, and a row per prompt would bury the events that matter.
   *
   * The session id is used, not decoration: a request that finds the store ahead of what the server
   * remembers for that session drops the remembered copy, so the next session start reads fresh.
   */
  @Access('authenticated')
  @Post('revision')
  async revision(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const { sessionId, originUrl } = parseBody(RevisionBodySchema, body)
    return this.resolution.revisions(sessionId, originUrl, identity.username)
  }

  /**
   * What a hook saw on the developer's machine, which no server-side record can see (W-60). The hook
   * reports and moves on: a refusal here is the caller's error and says what was expected, and the
   * route never blocks the session it reports on.
   */
  @Access('authenticated')
  @Post('observations')
  async observe(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const { sessionId, event, layer, detail, intent, mix } = parseBody(ObserveBodySchema, body)
    this.telemetry.record('session.observation', identity.username, sessionId, {
      observation: event,
      layer,
      note: detail,
      ...(event === 'tool.mix' ? { intent, mix } : {}),
    })
    return { recorded: true }
  }
}

// Absent stays absent; a present value is cut so one hook cannot put a page into the audit trail.
function optionalString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined
}

// A missing field is the caller's error and is named, rather than reaching a service as `undefined`
// and being answered as "this session has no state".
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`${field} is required`)
  }
  // Trimmed on the way OUT as well as on the way in. It was validated trimmed and returned raw, so
  // `" abc "` passed and then became a cache key and a wiki name — two values for one session.
  return value.trim()
}
