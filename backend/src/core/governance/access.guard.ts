import { ForbiddenException, Injectable } from '@nestjs/common'
import type { CanActivate, ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { ACCESS_KEY } from './access.decorator'
import type { AccessSpec } from './access.decorator'
import type { AuthedRequest } from './auth.guard'
import { ADMIN_ROLE } from './demo-accounts'

// Enforces the @Access policy after the global AuthGuard (registered right behind it in AppModule),
// which has attached request.identity. Only `admin` is enforced here; `authenticated` and
// `service-checked` pass, the latter being decided by the handler or a service.
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true
    const spec = this.reflector.getAllAndOverride<AccessSpec | undefined>(ACCESS_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    if (spec?.policy !== 'admin') return true
    // No identity (a @Public route marked admin) fails closed.
    const identity = context.switchToHttp().getRequest<AuthedRequest>().identity
    if (identity?.role !== ADMIN_ROLE) {
      throw new ForbiddenException(spec.text ?? 'Admin role required')
    }
    return true
  }
}
