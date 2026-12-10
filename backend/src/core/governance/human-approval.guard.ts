import {
  applyDecorators,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common'
import type { CanActivate, ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import type { AuthedRequest } from './auth.guard'
import { sessionInvalid } from './auth.service'
import { GovernanceService } from './governance.service'

// Human-judgement routes (confirm, discard, release go, send back, lift a suspension, ...) are only
// true if an agent cannot press the person's button. @HumanOnly(action) refuses any request whose
// identity is marked `via: 'agent'` with one audited 403, through the same denyWrite every other
// refusal uses.
//
// Where the marker comes from (and where it deliberately does not):
//   - a login session of an account with role 'Agent' (identityOfProfile, the one place a bearer
//     becomes an Identity), and
//   - everything over the MCP lane (MCP_PRINCIPAL / buildMcpServer): an agent acting for a person.
//   - Attempt tokens (harness/artifact/attempt-token.ts) get NO marker: they never become an
//     Identity. AuthService.authenticate() rejects them with 401, so a Pod holding one cannot reach
//     any route that reaches this guard; there is nothing to mark.
//
// Runs after the global AuthGuard (app guards run before route guards) and reads the identity it
// attached to request.identity. An absent identity means the route is not behind that guard; it
// fails closed with the same 401 rather than letting an unknown caller through.
export const HUMAN_ONLY_ACTION_KEY = 'governance:human-only-action'

@Injectable()
export class HumanOnlyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly governance: GovernanceService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<AuthedRequest & { params?: Record<string, string> }>()
    const identity = request.identity
    if (!identity) throw sessionInvalid()
    if (identity.via !== 'agent') return true
    const action = this.reflector.get<string>(HUMAN_ONLY_ACTION_KEY, context.getHandler())
    const target = Object.values(request.params ?? {}).join('/')
    this.governance.denyWrite({
      actor: identity.username,
      action,
      ...(target ? { target } : {}),
    })
    throw new ForbiddenException('This action is a person decision and is not open to an agent.')
  }
}

export const HumanOnly = (action: string) =>
  applyDecorators(SetMetadata(HUMAN_ONLY_ACTION_KEY, action), UseGuards(HumanOnlyGuard))

export interface HumanApprovalRoute {
  controller: string
  handler: string
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string // controller prefix + handler path
  action: string // the audit action of the denial
}

function route(
  controller: string,
  handler: string,
  method: HumanApprovalRoute['method'],
  path: string,
  action: string,
): HumanApprovalRoute {
  return { controller, handler, method, path, action }
}

// Every route that must carry @HumanOnly, by controller CLASS NAME (importing the classes here would
// make governance depend on every feature module). The census spec keeps this table and the
// decorators in step in both directions. Rulings: D2 (authorize stays open to agents for free
// drafts), D4 (doc-agent authorize/cancel open). The kb and station-6 actions keep the audit strings
// those controllers already use. The workflow/harness/advisor approval routes left with the old
// orchestration (redesign P0); every run decision now goes through HAC's POST /api/actions, whose
// admit pipeline refuses bots and agents (signerIsBot) and records the refusal instead of a guard.
/** @public test-support: imported by human-approval.census.spec.ts */
export const HUMAN_APPROVAL_ROUTES: readonly HumanApprovalRoute[] = [
  route('KbWriteController', 'confirm', 'POST', 'kb/write/drafts/:id/confirm', 'kb.write.confirm'),
  route(
    'Station6DraftsController',
    'confirm',
    'POST',
    'kb/station6/drafts/:chain/:id/confirm',
    'kb.write.station6.confirm',
  ),
  route(
    'Station6DraftsController',
    'redraft',
    'POST',
    'kb/station6/drafts/:chain/:id/redraft',
    'kb.write.station6.redraft',
  ),
  route(
    'Station6DraftsController',
    'discard',
    'DELETE',
    'kb/station6/drafts/:chain/:id',
    'kb.write.station6.dispose',
  ),
]

// Write handlers of the covered controllers that are deliberately NOT human-approval routes, each
// with the reason. A new write route on a covered controller must be added to the table (and
// decorated) or here, so forgetting is a red census.
/** @public test-support: imported by human-approval.census.spec.ts */
export const NOT_AN_APPROVAL: Readonly<Record<string, string>> = {
  'KbWriteController.openChain': 'opens a draft chain; no judgement',
  'KbWriteController.draft': 'produces a draft; no judgement',
  'KbWriteController.feedback': 'feedback on a draft; the draft stays unconfirmed',
  'KbWriteController.authorize':
    'D2: agents may authorize FREE drafts; the write gate refuses forced drafts',
  'KbWriteController.refresh': 'rebases a chain; no judgement',
  'KbWriteController.dispose': 'ends a chain; the wiki is untouched',
  'DocAgentController.request': 'opens a documentation request',
  'DocAgentController.answer': 'answers a clarification of the agent run',
  'DocAgentController.feedback': 'feedback on a draft',
  'DocAgentController.authorize': 'D4: open to agents (the owner free drafts, WP-41.19 lane)',
  'DocAgentController.cancel': 'D4: cancelling a request is open to agents',
  'DocAgentController.sweep': 'maintenance sweep',
}
