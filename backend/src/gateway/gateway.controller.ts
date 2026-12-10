import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import { parseBody } from '../core/http/zod-validation.pipe'
import { RegistryService } from '../core/registry/registry.service'
import { ToolGatewayService } from './tool-gateway.service'
import type { CallContext } from './tool'
import { Access } from '../core/governance/access.decorator'

// The HTTP invoke body. Identity is NOT accepted from the client (it is resolved from the token),
// and `callerKind` is omitted for the same reason: it says which front end a call arrived on, and
// the client is not the party that answers that. This route is the third door WP-40.5's admission
// fails closed on, so the field stays absent here rather than being guessed at.
//
// The type is what the handler reads; `InvokeBodySchema` below is what makes it true at runtime. This
// app installs no ValidationPipe, so without the explicit `parseBody` a `null` body or an array
// `input` reached the gateway as whatever the body parser produced.
//
// `token` is the old demo seam, and it is NOT an authentication channel any longer: the global
// `AuthGuard` (app.module.ts) refuses a request to this controller that carries no valid bearer
// header before the handler runs, so on the wire the header always wins and a body token is never
// read. It survives only for direct calls (the controller spec). Do not send credentials in a body:
// a body is what request logging, proxies and error reports capture.
type InvokeRequest = Omit<CallContext, 'identity' | 'callerKind'> & { token?: string }

// Unknown keys are stripped, which is how a client-supplied `identity`, `callerKind` or `token`
// never reaches the gateway. `tool` may be any string: an unknown or blank name is the gateway's to
// refuse, so that refusal keeps its audit row.
const InvokeBodySchema = z.object({
  tool: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
  runId: z.string().optional(),
  attribution: z
    .object({ agent: z.string(), prompt: z.string(), skills: z.array(z.string()) })
    .optional(),
})

// The thin REST surface for the Vue app (DESIGN-0014 §Technology — "a thin REST for the app";
// the MCP Streamable-HTTP transport for AI clients is deferred). Every request passes the front of
// the governance envelope first: it must carry a valid token, which we resolve to the authoritative
// principal here (DESIGN-0014-A §authenticate → identity). Unauthenticated calls are rejected (401)
// before any tool is reached, and the client cannot spoof identity — only the token decides it.
@Controller('gateway')
export class GatewayController {
  constructor(
    private readonly gateway: ToolGatewayService,
    private readonly auth: AuthService,
    private readonly registry: RegistryService,
  ) {}

  // The curated tool surface (white-list) the client may call. Gated: an unauthenticated client
  // sees nothing.
  @Get('tools')
  tools(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return this.gateway.list()
  }

  // The curated extension surface (REQ-0020 / DESIGN-0014-D): the connector + agent descriptors the
  // registry exposes — `disabled` hidden, `deprecated` out of the list. Authenticated like the rest.
  @Get('extensions')
  extensions(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return this.registry.list()
  }

  // Resolve a single extension by id. `deprecated` stays resolvable (so an existing binding still
  // works, with its `replacedBy` successor visible); `disabled`/unknown ids are 404.
  @Get('extensions/:id')
  extension(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    const descriptor = this.registry.resolve(id)
    if (!descriptor) {
      throw new NotFoundException(`Extension not available: ${id}`)
    }
    return descriptor
  }

  // Run one tool through the governance envelope. The resolved principal overrides any
  // client-supplied identity, so the acting identity cannot be forged. Authenticated before the body
  // is looked at, as every hand-authenticating handler here does.
  //
  // 200, not Nest's POST default of 201: this runs a tool and returns its result, nothing is created
  // (the same class of defect `kb-write.controller.ts` pins its status codes against).
  @Access('authenticated')
  @Post('invoke')
  @HttpCode(HttpStatus.OK)
  invoke(@Body() body: InvokeRequest, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization) ?? body.token)
    const request = parseBody(InvokeBodySchema, body)
    return this.gateway.invoke({
      identity,
      tool: request.tool,
      input: request.input,
      runId: request.runId,
      attribution: request.attribution,
    })
  }
}
