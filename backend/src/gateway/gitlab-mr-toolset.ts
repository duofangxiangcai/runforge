import { BadRequestException } from '@nestjs/common'
import type { MrBffService } from '../mr-bff/mr-bff.service'
import type { CallContext, GatewayTool } from './tool'

// The gitlab axis on the gateway: the SAME per-user, governed reads and the one bounded write that the
// /api/mr BFF serves (the caller's own GitLab PAT from the connector credential store, WP-41.24's
// GitLabHttpClient underneath). Deliberately not a FederatedConnector: no upstream MCP server is bound
// in production and a second GitLab client would be a second custody path. No `authRef`.
//
// ponytail: `mr.read` returns the whole MR detail including diffs; cap or page it if an agent run
// starts to pay for it.
const arg = (ctx: CallContext, key: string): string => {
  const value = ctx.input?.[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestException(`"${key}" is required`)
  }
  return value.trim()
}

export function gitlabMrToolset(mr: Pick<MrBffService, 'get' | 'comment'>): GatewayTool[] {
  return [
    {
      name: 'gitlab.mr.read',
      axis: 'gitlab',
      kind: 'read',
      action: 'mr.read',
      title: 'Read a merge request as the calling user',
      handler: (ctx) => mr.get(ctx.identity, arg(ctx, 'project'), arg(ctx, 'iid')),
    },
    {
      name: 'gitlab.mr.comment',
      axis: 'gitlab',
      kind: 'write',
      action: 'mr.comment',
      title: 'Comment on a merge request as the calling user (bounded write)',
      handler: (ctx) =>
        mr.comment(ctx.identity, arg(ctx, 'project'), arg(ctx, 'iid'), arg(ctx, 'note')),
    },
  ]
}
