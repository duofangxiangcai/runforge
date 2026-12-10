import {
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Body,
} from '@nestjs/common'
import { z } from 'zod'
import { AuditStore } from '../../audit/audit.store'
import { Access } from '../../governance/access.decorator'
import { AuthService } from '../../governance/auth.service'
import { parseBody } from '../../http/zod-validation.pipe'
import { AiProviderService } from '../ai-provider.service'
import type { GatewayModelPrice } from '../ai-provider.types'
import { GatewayService, MODEL_GATEWAY_ADMIN } from '../gateway.service'
import { PURPOSES, declOf } from '../purposes'
import { GatewayRefusal } from '../refusal'
import type { RouteRow } from '../routes'

// The gateway half of the `/ai-providers` page (design P§3.10, P§3.16): routes, state strip, refusal
// list, import report, settings, block clearing, lock takeover and prices. Session bearer as on the
// provider routes (A-18: no role check); every write declares `@Access('authenticated')`, parses its
// body with `parseBody` and appends an `ai-provider.*` audit row naming the user and the diff (I-18).
// Nothing here returns a credential: routes, rows and prices carry ids and numbers only.
//
// Registered BEFORE `AiProviderController` in the module, so `GET /ai-providers/routes` and
// `PUT /ai-providers/settings` are not taken for `GET /:id` and `PUT /:id`.

const RouteBodySchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
})

const SettingsBodySchema = z.object({ verificationMode: z.boolean() })

const price = z.number().min(0)
const PricesBodySchema = z.object({
  models: z
    .array(
      z.object({
        modelId: z.string().min(1),
        inPerM: price,
        outPerM: price,
        cachedPerM: price.optional(),
      }),
    )
    .max(500),
})

const CallsQuerySchema = z.object({
  outcome: z.string().min(1).max(40).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
})

const routeOf = (r: RouteRow | null | undefined) =>
  r ? { providerId: r.providerId, modelId: r.modelId } : null

/** A refusal from a route write keeps the gateway's status and code. */
function asHttp(err: unknown): unknown {
  return err instanceof GatewayRefusal
    ? new HttpException({ code: err.code, message: err.message }, err.httpStatus)
    : err
}

/** Awaits a route write; a refusal leaves as the HTTP exception with the gateway's status. */
async function viaHttp<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (e) {
    throw asHttp(e)
  }
}

@Controller('ai-providers')
export class GatewayAdminController {
  constructor(
    private readonly auth: AuthService,
    private readonly audit: AuditStore,
    private readonly providers: AiProviderService,
    @Inject(MODEL_GATEWAY_ADMIN) private readonly gateway: GatewayService,
  ) {}

  @Get('routes')
  async routes(@Headers('authorization') authorization?: string) {
    this.user(authorization)
    return this.gateway.routeTable()
  }

  @Access('authenticated')
  @Put('routes/group/:group')
  async putGroup(
    @Param('group') group: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.user(authorization)
    const valid = parseBody(RouteBodySchema, body)
    if (!PURPOSES.some((p) => p.group === group)) {
      throw new NotFoundException(`unknown purpose group ${group}`)
    }
    const out = await viaHttp(this.gateway.putGroup(group, valid.providerId, valid.modelId, by))
    this.record(by, 'ai-provider.route-group', `group:${group}`, {
      before: routeOf(out.before),
      after: routeOf(out.after),
      kept: out.kept,
    })
    return out
  }

  @Access('authenticated')
  @Put('routes/:purpose')
  async putRoute(
    @Param('purpose') purpose: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.user(authorization)
    const valid = parseBody(RouteBodySchema, body)
    this.assertWritable(purpose)
    const out = await viaHttp(this.gateway.putRoute(purpose, valid.providerId, valid.modelId, by))
    this.record(by, 'ai-provider.route', purpose, {
      before: routeOf(out.before),
      after: routeOf(out.after),
    })
    return out.after
  }

  @Access('authenticated')
  @Post('routes/:purpose/undo')
  async undoRoute(
    @Param('purpose') purpose: string,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.user(authorization)
    this.assertWritable(purpose)
    const out = await viaHttp(this.gateway.undoRoute(purpose, by))
    this.record(by, 'ai-provider.route-undo', purpose, {
      before: routeOf(out.before),
      after: routeOf(out.after),
    })
    return out.after
  }

  @Access('authenticated')
  @Delete('routes/:purpose')
  async clearRoute(
    @Param('purpose') purpose: string,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.user(authorization)
    this.assertWritable(purpose)
    const out = await this.gateway.clearRoute(purpose, by)
    this.record(by, 'ai-provider.route-clear', purpose, {
      before: routeOf(out.before),
      after: null,
    })
    return { cleared: purpose }
  }

  @Get('state')
  async state(@Headers('authorization') authorization?: string) {
    this.user(authorization)
    return this.gateway.state()
  }

  @Get('calls')
  async calls(@Query() query: unknown, @Headers('authorization') authorization?: string) {
    this.user(authorization)
    const valid = parseBody(CallsQuerySchema, query)
    return this.gateway.calls(valid.outcome, valid.limit ?? 100)
  }

  @Get('import-report')
  async importReport(@Headers('authorization') authorization?: string) {
    this.user(authorization)
    return this.gateway.importReport()
  }

  @Access('authenticated')
  @Put('settings')
  async settings(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const by = this.user(authorization)
    const valid = parseBody(SettingsBodySchema, body)
    const { before } = await this.gateway.setVerificationMode(valid.verificationMode, by)
    this.record(by, 'ai-provider.settings', 'ai_gateway_setting', {
      verificationMode: { before, after: valid.verificationMode },
    })
    return valid
  }

  @Access('authenticated')
  @Post('gateway-lock/takeover')
  async takeOver(@Headers('authorization') authorization?: string) {
    const by = this.user(authorization)
    const result = await this.gateway.takeOverLock(by)
    // The audit entry is this action's (I-18); the lock itself only logs.
    if (result === 'taken') {
      this.record(by, 'ai-provider.lock-takeover', 'gateway-lock', { result })
      return { result }
    }
    const error = result === 'holder-alive' ? 'holder-alive' : result.error
    const outcome = result === 'holder-alive' ? 'denied' : 'error'
    this.record(by, 'ai-provider.lock-takeover', 'gateway-lock', { result: error }, outcome)
    throw new ConflictException(
      result === 'holder-alive' ? 'the lock holder is alive; nothing was taken over' : error,
    )
  }

  @Access('authenticated')
  @Post(':id/clear-block')
  async clearBlock(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const by = this.user(authorization)
    await this.requireProvider(id)
    await this.providers.clearBlock(id, by)
    await this.gateway.reload()
    return { cleared: id }
  }

  @Get(':id/prices')
  async prices(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    this.user(authorization)
    await this.requireProvider(id)
    return this.gateway.priceList(id)
  }

  @Access('authenticated')
  @Put(':id/prices')
  async setPrices(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const by = this.user(authorization)
    const valid = parseBody(PricesBodySchema, body)
    const p = await this.requireProvider(id)
    const known = new Set(p.models.map((m) => m.modelId))
    const unknown = valid.models.filter((m) => !known.has(m.modelId)).map((m) => m.modelId)
    if (unknown.length > 0) {
      throw new BadRequestException(`not a model of provider ${id}: ${unknown.join(', ')}`)
    }
    const models: GatewayModelPrice[] = valid.models
    const before = await this.gateway.priceList(id)
    await this.gateway.setPrices(id, models)
    this.record(by, 'ai-provider.prices', id, { before, after: models })
    return models
  }

  private user(authorization: string | undefined): string {
    return this.auth.authenticate(AuthService.bearer(authorization)).username
  }

  private async requireProvider(id: string) {
    const p = await this.providers.get(id)
    if (!p) throw new NotFoundException(`Unknown AI provider: ${id}`)
    return p
  }

  /** `*` is the default route; anything else must be a declared purpose that slice 1 routes. */
  private assertWritable(purpose: string): void {
    if (purpose === '*') return
    const decl = declOf(purpose)
    if (!decl) throw new NotFoundException(`unknown purpose ${purpose}`)
    if (decl.envRoutedUntilSlice2) {
      throw new ConflictException(`${purpose} is routed by environment until slice 2 (read-only)`)
    }
  }

  private record(
    actor: string,
    action: string,
    target: string,
    detail: Record<string, unknown>,
    outcome: 'ok' | 'denied' | 'error' = 'ok',
  ): void {
    this.audit.append({ actor, action, target, outcome, axis: 'agent', detail })
  }
}
