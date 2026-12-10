import type { CallContext, GatewayTool } from './tool'

// A canned toolset for TESTS. `GatewayModule` wires none of it: every axis there is real (the
// erpnext relay connector, the per-user GitLab MR service, the ingested KB index), so this file is
// imported only by specs that need a `ToolGatewayService` with a known, local-only tool set. No
// external system is touched, and the canned answers (including `kb.search`'s fixed `asOf`) are
// not the shape of any live tool; code against the real toolsets, not against these.
//
// What it holds: the `erpnext` axis (`relay.read`, `relay.create`, `relay.advance`, `thread.post`),
// the `gitlab` axis (`mr.read`, `mr.comment`) and one `kb` tool (`kb.search`). The writes are
// `relay.create`, `relay.advance`, `thread.post` and `mr.comment` — bounded and never destructive,
// so they pass the governance bounded-write guard. Arguments reach a handler only after the gateway
// door has validated them against `mcp-tool-schemas.ts`, which requires the ids, texts and notes
// the defaults below would otherwise stand in for.

const str = (input: CallContext['input'], key: string, fallback = ''): string => {
  const value = input?.[key]
  return typeof value === 'string' ? value : fallback
}

export function mockToolset(): GatewayTool[] {
  return [
    {
      name: 'erpnext.relay.read',
      axis: 'erpnext',
      kind: 'read',
      action: 'relay.read',
      title: 'Read a DE↔CN relay ticket (full relay shape)',
      authRef: 'erpnext-svc',
      handler: (ctx) => ({
        id: str(ctx.input, 'id', 'REL-1001'),
        title: 'Add SEPA mandate export to the billing run',
        side: 'DE',
        stage: 'CN-implements',
        de: { author: 'mueller', summary: 'Spec finalised; ready for CN implementation.' },
        cn: { assignee: 'wang', status: 'in-progress' },
        thread: [{ at: '2026-06-07T09:00:00Z', by: 'mueller', text: 'Handover complete.' }],
      }),
    },
    {
      name: 'erpnext.relay.create',
      axis: 'erpnext',
      kind: 'write',
      action: 'relay.create',
      title: 'Create a DE↔CN relay ticket',
      authRef: 'erpnext-svc',
      handler: (ctx) => ({
        id: 'REL-1002',
        title: str(ctx.input, 'title', 'Untitled relay ticket'),
        side: 'DE',
        stage: 'DE-draft',
        created: true,
      }),
    },
    {
      name: 'erpnext.relay.advance',
      axis: 'erpnext',
      kind: 'write',
      action: 'relay.advance',
      title: 'Advance a relay ticket to the next stage',
      authRef: 'erpnext-svc',
      handler: (ctx) => ({
        id: str(ctx.input, 'id', 'REL-1001'),
        stage: str(ctx.input, 'stage', 'CN-implements'),
        advanced: true,
      }),
    },
    {
      name: 'erpnext.thread.post',
      axis: 'erpnext',
      kind: 'write',
      action: 'thread.post',
      title: 'Post a thread message / attach an artifact on a relay ticket (agent write-back)',
      authRef: 'erpnext-svc',
      handler: (ctx) => ({
        id: str(ctx.input, 'id', 'REL-1001'),
        kind: str(ctx.input, 'kind', 'human'), // 'agent' for an agent-attributed write-back
        text: str(ctx.input, 'text', ''),
        posted: true,
      }),
    },
    {
      name: 'gitlab.mr.read',
      axis: 'gitlab',
      kind: 'read',
      action: 'mr.read',
      title: 'Read a merge request (federated GitLab)',
      authRef: 'gitlab-svc',
      handler: (ctx) => ({
        iid: str(ctx.input, 'iid', '42'),
        title: 'feat(billing): SEPA mandate export',
        state: 'opened',
        author: 'wang',
        changes: 7,
      }),
    },
    {
      name: 'gitlab.mr.comment',
      axis: 'gitlab',
      kind: 'write',
      action: 'mr.comment',
      title: 'Comment on a merge request (bounded federated write)',
      authRef: 'gitlab-svc',
      handler: (ctx) => ({
        iid: str(ctx.input, 'iid', '42'),
        note: str(ctx.input, 'note', ''),
        posted: true,
      }),
    },
    {
      name: 'kb.search',
      axis: 'kb',
      kind: 'read',
      action: 'kb.search',
      title: 'Unified hybrid KB search (lexical + vector) with citations',
      handler: (ctx) => ({
        query: str(ctx.input, 'q'),
        asOf: '2026-06-08T00:00:00Z',
        hits: [
          {
            title: 'SEPA mandate export — billing handbook',
            source: 'confluence',
            score: 0.91,
            citation: 'confluence://billing/sepa-mandate#export',
            snippet: 'Mandates are exported as part of the nightly billing run…',
          },
          {
            title: 'REL-1001 relay ticket',
            source: 'erpnext',
            score: 0.78,
            citation: 'erpnext://relay/REL-1001',
            snippet: 'Add SEPA mandate export to the billing run.',
          },
        ],
      }),
    },
  ]
}
