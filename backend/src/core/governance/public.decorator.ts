import { SetMetadata } from '@nestjs/common'

// Why a route may be reached without a session bearer. The global AuthGuard denies every route that
// does not carry one of these, so "public" is always a visible, reasoned decision in the code.
//   login          - establishes or ends a session (login, logout, the OIDC flow).
//   webhook-secret - the caller proves itself with its own shared secret (GitLab, ERPNext, ...).
//   attempt-token  - a harness Pod presents a signed attempt token, not a session.
//   stream-ticket  - authenticated by a one-time stream ticket, or by a session that must NOT slide
//                    its idle window (stream reconnects are not activity).
//   mcp-person     - the developer MCP lane (/api/mcp). The controller checks a Keycloak bearer
//                    itself: kb.document needs a signed-in person behind
//                    MCP_DOCUMENT_REQUIRES_LOGIN (off by default); reads need a person unless
//                    MCP_READS_REQUIRE_LOGIN=false; see KNOWN_OPEN_ROUTES.
//   mcp-pod        - the Pod MCP lane (/api/mcp/attempt). A Pod holds no credential: reads stay
//                    open, kb.document is refused server-side; see KNOWN_OPEN_ROUTES.
//   probe          - liveness/readiness probes.
//   agent-run-bearer - an advisor run's Pod presents its per-run bearer (advisors/runtime/pod),
//                    checked by the controller against the run id; void once the run ended.
//   docs-run-token - a documentation run's Pod presents its purpose-less run token
//                    (harness/docs-run), checked by the controller against the run id; void once the run settled.
export type PublicKind =
  | 'login'
  | 'webhook-secret'
  | 'attempt-token'
  | 'stream-ticket'
  | 'mcp-person'
  | 'mcp-pod'
  | 'probe'
  | 'agent-run-bearer'
  | 'docs-run-token'

export const PUBLIC_KIND_KEY = 'auth:public-kind'

export const Public = (kind: PublicKind) => SetMetadata(PUBLIC_KIND_KEY, kind)

// The routes that are open with NO credential of their own (kinds whose reason is "nothing yet",
// not "something else authenticates it"). Adding a route of one of these kinds must show up here, so
// a new open route is a visible diff.
/** @public test-support: imported by route-census.spec.ts */
export const KNOWN_OPEN_ROUTES: readonly {
  kind: PublicKind
  controller: string
  reason: string
}[] = [
  {
    kind: 'probe',
    controller: 'HealthController',
    reason: 'chart liveness probes call /api/health',
  },
  {
    kind: 'probe',
    controller: 'HltProbesController',
    reason:
      '/api/livez, /api/readyz, /api/startupz, /api/metrics (HLT): kubelet probes and the metrics scrape',
  },
  {
    kind: 'probe',
    controller: 'ModelGatewayController',
    reason: 'restart readiness for scripts/ai-restart-ready.sh; the handler answers loopback only',
  },
  {
    kind: 'mcp-person',
    controller: 'McpController',
    reason:
      'developer lane: kb.document needs a signed-in person once MCP_DOCUMENT_REQUIRES_LOGIN ' +
      'is on; reads need a signed-in person unless MCP_READS_REQUIRE_LOGIN=false',
  },
  {
    kind: 'mcp-pod',
    controller: 'McpController',
    reason: 'Pod lane holds no credential: reads open, kb.document refused server-side',
  },
]
