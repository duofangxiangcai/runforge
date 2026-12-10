import { ForbiddenException } from '@nestjs/common'
import type { ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { AuditStore } from '../audit/audit.store'
import { GovernanceService } from './governance.service'
import { HumanOnlyGuard } from './human-approval.guard'

// Shared by the covered controllers' specs: runs the REAL HumanOnlyGuard against the real handler
// metadata (so a removed @HumanOnly fails here), once as an agent identity and once as a person.
export function expectHumanOnly(
  controller: { prototype: object },
  handler: string,
  action: string,
): void {
  const fn = (controller.prototype as Record<string, unknown>)[handler] as () => unknown
  const run = (identity: object) => {
    const audit = new AuditStore()
    const guard = new HumanOnlyGuard(new Reflector(), new GovernanceService(audit))
    const ctx = {
      getHandler: () => fn,
      switchToHttp: () => ({ getRequest: () => ({ identity, params: { id: 'x' } }) }),
    } as unknown as ExecutionContext
    return { audit, call: () => guard.canActivate(ctx) }
  }
  const agent = run({ username: 'bot', role: 'Agent', via: 'agent' })
  expect(agent.call).toThrow(ForbiddenException)
  expect(agent.audit.list()).toEqual([
    expect.objectContaining({ actor: 'bot', action, outcome: 'denied' }),
  ])
  expect(run({ username: 'wang', role: 'Admin' }).call()).toBe(true)
  // The decorator is what wires the guard to the route.
  expect(Reflect.getMetadata('__guards__', fn)).toContain(HumanOnlyGuard)
}
