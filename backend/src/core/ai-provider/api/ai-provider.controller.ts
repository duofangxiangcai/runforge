import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common'
import { z } from 'zod'
import { AiProviderService } from '../ai-provider.service'
import { AiProviderTester } from '../ai-provider.tester'
import type { AiProvider } from '../ai-provider.types'
import { GatewayService, MODEL_GATEWAY_ADMIN } from '../gateway.service'
import { AuthService } from '../../governance/auth.service'
import { parseBody } from '../../http/zod-validation.pipe'
import { Access } from '../../governance/access.decorator'

// The thin REST face for the AI provider manager (REQ-0030). Deny-by-default auth like the rest
// (DESIGN-0014-A): every call must carry a valid bearer; the authenticated principal is the
// `updatedBy` provenance. NONE of these endpoints ever return a credential value — the service yields
// only `credentialSet`, and the credential is write-only via `PUT /:id/credential`.
type SaveBody = AiProvider & { credential?: string }

// The gateway fields a person may set (design P§3.10). The block (`blockedReason`/`blockedAt`), the
// importer's `imported` mark and `authMode` are the server's: clearing a block has its own audited
// route, and the other two come only from the env importer. A field the body does not name is left
// out, so the stored value stays (`AiProviderService.save`); `null` clears it.
const CLIENT_GATEWAY_FIELDS = [
  'billing',
  'toolsSupported',
  'proxyUrl',
  'budgetUsd',
  'budgetTokens',
  'budgetSince',
  'dayBudgetUsd',
  'warnPct',
] as const satisfies readonly (keyof AiProvider)[]

function clientGatewayFields(given: SaveBody): Partial<AiProvider> {
  return Object.fromEntries(
    CLIENT_GATEWAY_FIELDS.filter((k) => k in given).map((k) => [k, given[k] ?? undefined]),
  ) as Partial<AiProvider>
}

// `setCredential`'s schema. `create`/`update` (the two save routes below) keep going through
// `clientFields`'s hand parsing — that whitelist does more than a shape check (it drops
// server-derived fields), so folding it into a schema is a bigger change than this finding asked
// for and stays out of scope here.
const SetCredentialBodySchema = z.object({
  credential: z.string().min(1),
})

// Pick the client-controlled fields out of the request body, one by one.
//
// This app installs NO ValidationPipe, so `@Body()` is whatever `JSON.parse` produced and a spread
// into `as AiProvider` is a cast over unvalidated data, not a check. Spreading also declares the
// server-derived fields — `builtin`, `authRef`, the `last*` health readings, `updatedAt` /
// `updatedBy` — as things the client supplies, which is backwards: they are the server's to set,
// and the service overwrites the four placeholders below. The whitelist is exactly the frontend's
// `AiProviderInput` (frontend/src/ai/types.ts), which already documents this same set.
//
// `models` and `tags` are coerced to arrays rather than passed through: a body without `models`
// used to reach `validateProvider`, whose `p.models.map(...)` threw a TypeError — a 500 for a
// malformed request, where the validator's own answer is a 400. The coercion is of the ARRAY only;
// what is inside it is checked by `validateProvider`, which reports a malformed entry as an error
// rather than dropping it here, so the client is told about the model it sent.
//
// `body` is optional because `@Body()` really is `undefined` sometimes: nothing here declares a
// ValidationPipe and nothing marks the parameter required, so a POST whose `Content-Type` matches
// neither registered parser arrives with no body at all. Reading `typeof body.id` off that threw a
// TypeError — a 500 for a request whose header was mistyped, where the validator's answer is the
// 400 naming what is missing. An absent body is read as an empty one and takes the same path as
// `{}`, which the spec above already pins to a 400. `null` lands here too, from a literal `null`
// body.
function clientFields(body: SaveBody | undefined): AiProvider {
  const given = body ?? ({} as SaveBody)
  return {
    id: typeof given.id === 'string' ? given.id.trim() : '',
    displayName: given.displayName,
    providerType: given.providerType,
    baseUrl: given.baseUrl,
    location: given.location,
    status: given.status,
    authKind: given.authKind,
    defaultModelId: given.defaultModelId,
    models: Array.isArray(given.models) ? given.models : [],
    tags: Array.isArray(given.tags) ? given.tags : [],
    ...clientGatewayFields(given),
    // Server-derived. Present only to satisfy the type; `save` sets all four, and it is the one
    // place that may decide `builtin`.
    builtin: false,
    authRef: '',
    updatedAt: '',
    updatedBy: '',
  }
}

@Controller('ai-providers')
export class AiProviderController {
  constructor(
    private readonly service: AiProviderService,
    private readonly tester: AiProviderTester,
    private readonly auth: AuthService,
    @Inject(MODEL_GATEWAY_ADMIN) private readonly gateway: GatewayService,
  ) {}

  @Get()
  async list(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return this.service.list()
  }

  @Get(':id')
  async get(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    const view = await this.service.get(id)
    if (!view) {
      throw new NotFoundException(`Unknown AI provider: ${id}`)
    }
    return view
  }

  @Access('authenticated')
  @Post()
  async create(@Body() body?: SaveBody, @Headers('authorization') authorization?: string) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    return this.saved(clientFields(body), body?.credential, by)
  }

  @Access('authenticated')
  @Put(':id')
  async update(
    @Param('id') id: string,
    @Body() body?: SaveBody,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    // The path id wins over any id in the body — the route names the resource being updated.
    return this.saved({ ...clientFields(body), id }, body?.credential, by)
  }

  // Same absent-body case as the two save routes above, and the same answer: `@Body()` is
  // `undefined` for a POST or PUT whose `Content-Type` matches no registered parser, and
  // `body.credential` threw a TypeError on it — a 500 for a mistyped header. This was already
  // fixed by hand (`186b195d`) before `parseBody` below existed; converting it to a declared schema
  // doesn't change the accepted shape, it just moves the same check into the form
  // `scripts/ratchets/validation-coverage.js` can see. Auth still runs first — `parseBody` is called after
  // `this.auth.authenticate(...)`, same as the hand-written check it replaces
  // (`ai-provider.controller.spec.ts`, "setCredential authenticates before it looks at the body").
  //
  // The check is on the value and not only on the body, because `SecretStore.provide` stores
  // whatever it is handed: a body of `{}` used to install `undefined` as this provider's credential
  // and report success, which is a route named `credential` quietly wiping one. A non-empty string
  // or nothing — the same reading `save` already takes of its optional credential
  // (`if (opts.credential)`), so the two paths cannot disagree about what counts as one. The schema
  // is required (not `.optional()`): an absent body used to reach this exact `throw`, so rejecting
  // it at the boundary changes only the wording of the 400, not whether one happens.
  @Access('authenticated')
  @Put(':id/credential')
  async setCredential(
    @Param('id') id: string,
    @Body() body: { credential?: unknown },
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    const valid = parseBody(SetCredentialBodySchema, body)
    const view = await this.service.setCredential(id, valid.credential, by)
    await this.gateway.reload()
    return view
  }

  @Access('authenticated')
  @Post(':id/disable')
  async disable(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    const view = await this.service.disable(id, by)
    await this.gateway.reload()
    return view
  }

  @Access('authenticated')
  @Delete(':id')
  async remove(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    await this.service.delete(id, by)
    await this.gateway.reload()
    return { deleted: id }
  }

  // "Re-check": the free probe (design R-27). An unknown id is a 404 here as on `GET /:id`; only a
  // real connection failure is a 200 `ok: false`. A probe that succeeds clears an upstream block
  // (I-17), audited as a re-check.
  @Access('authenticated')
  @Post(':id/test')
  async test(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const by = this.auth.authenticate(AuthService.bearer(authorization)).username
    if (!(await this.service.get(id))) {
      throw new NotFoundException(`Unknown AI provider: ${id}`)
    }
    const result = await this.tester.test(id)
    if (result.ok) {
      await this.service.clearBlock(id, by, 're-check')
      await this.gateway.reload()
    }
    return result
  }

  // The gateway reads providers from its own copy: reload it so the next call sees the save, and
  // re-read account spend from the ledger when the budget's start moved.
  private async saved(input: AiProvider, credential: string | undefined, by: string) {
    const before = await this.service.get(input.id)
    const view = await this.service.save(input, { credential }, by)
    await this.gateway.reload()
    if (before?.budgetSince !== view.budgetSince) await this.gateway.reseedBudgets()
    return view
  }
}
