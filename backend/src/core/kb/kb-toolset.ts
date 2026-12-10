import type { CallContext, GatewayTool } from '../../gateway/tool'
import type { KbReadService } from './kb-read.service'
import type { KbSearchService } from './kb-search.service'

// The bridge from the KB reader to the gateway router (DESIGN-0014-C §Reader = the `kb.search` tool
// inside the gateway). Produces the real `kb.search` `GatewayTool` backed by the ingested index — a
// drop-in for the mock `kb.search` behind the `GATEWAY_TOOLSET` seam. Because it enters the same front
// door, a KB search still passes the one governance envelope and is audited like any other call (a KB
// read is audited `success`; a stale index surfaces as the `asOf` on the result, not a failure).
//
// The returned shape is a superset of the mock's (`query` · `asOf` · `hits[{title,source,score,
// citation,snippet}]`) plus `indexVersion` and structured `via` provenance, so the REQ-0006 KB
// assistant consuming it is unaffected when mock→real flips.
//
// `kb.search` and `kb.read` are native/local tools: no `authRef` (they read the local index, not a
// backend system).
export function kbToolset(search: KbSearchService, read: KbReadService): GatewayTool[] {
  return [
    {
      name: 'kb.search',
      axis: 'kb',
      kind: 'read',
      action: 'kb.search',
      title: 'Unified hybrid KB search (lexical + vector) with citations',
      handler: (ctx: CallContext) =>
        search.search(str(ctx.input, 'q'), ctx.identity.username, num(ctx.input, 'limit')),
    },
    {
      name: 'kb.read',
      axis: 'kb',
      kind: 'read',
      action: 'kb.read',
      title: 'Expand a KB citation into its section, or read the whole document',
      // Paired with `kb.search`: search locates, read expands. Without it a client can only see the
      // fragment, never the full document — breaking the protocol at the gateway boundary (search +
      // fetch is a hard convention Glean, OpenAI, knowledge-rag, Context7 and mcpdoc converge on
      // independently; ChatGPT refuses a server missing either half outside Developer Mode).
      handler: (ctx: CallContext) => {
        const documentId = str(ctx.input, 'documentId')
        const anchor = ctx.input?.anchor
        // `revision` is optional and names the passage the caller already read. It never refuses:
        // the bytes come back either way and `citationChanged` says whether they moved (WP-39.7).
        // With an anchor it is compared with that section; without one, with every passage of the
        // document, so a whole-document read honours it too.
        const revision = str(ctx.input, 'revision') || undefined
        return typeof anchor === 'string' && anchor !== ''
          ? read.resolveCitation(documentId, anchor, ctx.identity.username, revision)
          : read.getDocument(documentId, ctx.identity.username, revision)
      },
    },
  ]
}

function str(input: CallContext['input'], key: string, fallback = ''): string {
  const value = input?.[key]
  return typeof value === 'string' ? value : fallback
}

function num(input: CallContext['input'], key: string): number | undefined {
  const value = input?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
