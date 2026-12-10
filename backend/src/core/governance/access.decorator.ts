import { SetMetadata } from '@nestjs/common'

// The access policy of a route, declared where the route is. The global AuthGuard only
// authenticates; this says who may then do what, and the route census (route-census.spec.ts) fails
// for any non-GET route that declares none. Class-level applies to every handler, a method-level
// declaration overrides it. Public routes keep using @Public.
//   admin           - the AccessGuard refuses any identity whose role is not ADMIN_ROLE with a 403.
//                     The optional text is the 403 message (default 'Admin role required').
//   authenticated   - any logged-in principal may call it; nothing narrows it further. Declaring it
//                     makes an open route visible, it is not a statement that open is right.
//   service-checked - the handler or a service decides (ownership, membership, an admin check that
//                     audits its refusal, ...). The mandatory text says where.
export type AccessPolicy = 'admin' | 'authenticated' | 'service-checked'

export interface AccessSpec {
  policy: AccessPolicy
  text?: string
}

export const ACCESS_KEY = 'governance:access'

export function Access(policy: 'admin', message?: string): ClassDecorator & MethodDecorator
export function Access(policy: 'authenticated'): ClassDecorator & MethodDecorator
export function Access(policy: 'service-checked', where: string): ClassDecorator & MethodDecorator
export function Access(policy: AccessPolicy, text?: string): ClassDecorator & MethodDecorator {
  return SetMetadata(ACCESS_KEY, { policy, text } satisfies AccessSpec)
}
