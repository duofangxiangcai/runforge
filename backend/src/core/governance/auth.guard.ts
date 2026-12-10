import { Injectable } from '@nestjs/common'
import type { CanActivate, ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { assignLogContext } from '../logging/log-context'
import { userRef } from '../logging/user-ref'
import { AuthService } from './auth.service'
import type { Identity } from './identity'
import { PUBLIC_KIND_KEY } from './public.decorator'

// A request after AuthGuard: `identity` is set on every route that is not @Public.
export interface AuthedRequest {
  headers?: { authorization?: string }
  identity?: Identity
}

// Default-deny authentication for every HTTP route (registered once as APP_GUARD in AppModule).
// A route is reachable without a session only when it carries an explicit @Public(kind) marker.
// Guards run before interceptors, so an anonymous multipart upload is refused before multer reads
// the body. It calls authenticate(), so a guarded request slides the session's idle window, and a
// refusal is the exact sessionInvalid() 401 (code 'session-invalid') the frontend signs out on. The
// handlers' own authenticate() calls stay as belt-and-braces.
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    // WebSocket gateways authenticate themselves with a stream ticket on upgrade.
    if (context.getType() !== 'http') return true
    const kind = this.reflector.getAllAndOverride<string | undefined>(PUBLIC_KIND_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    if (kind) return true
    const request = context.switchToHttp().getRequest<AuthedRequest>()
    request.identity = this.auth.authenticate(AuthService.bearer(request.headers?.authorization))
    // The request's later lines name the user only by pseudonym: the username can be an email.
    assignLogContext({ userRef: userRef(request.identity.username) })
    return true
  }
}
