// S6 `pkd/source/wiki-page` (PKD §6.1, K-227): the current pages the doc-writer may change, each with
// its revision (the base `write-wiki` expects) and its layer. Which pages: `params.pages`, plus the
// pages the wiki search finds for the ticket. Optional Input: an unreadable wiki is `failed`, a wiki
// with no matching page is stated as content with no pages.
import type { JsonValue, SourceManifest, SourcePlugin } from '../../../visit/ph/sdk'
import {
  callContext,
  isObj,
  manifestOf,
  numParam,
  portFailed,
  sized,
  strList,
} from '../../lib/plugin'
import type { PortRead } from '../../lib/plugin'
import { layerOf, parsePage, type WikiPageFact } from './lib/doc'

type Ctx = ReturnType<typeof callContext>
export interface WikiPageReadPort {
  read(
    page: string,
    ctx: Ctx,
  ): Promise<PortRead<{ page: string; title: string; content: string; revision: string }>>
  search(
    q: string,
    limit: number,
    ctx: Ctx,
  ): Promise<PortRead<Array<{ page: string; excerpt?: string }>>>
}

export const WIKI_PAGE_SOURCE: SourcePlugin = {
  manifest: manifestOf<SourceManifest>('pkd/source/wiki-page'),
  async read(req, ports) {
    const port = ports['wiki.read'] as WikiPageReadPort
    const ctx = callContext(req)
    const pages = new Set(
      strList(isObj(req.params) ? req.params.pages : undefined).filter((p) => parsePage(p)),
    )
    const limit = numParam(req.params, 'searchLimit') ?? 10
    if (limit > 0) {
      const hits = await port.search(req.run.ticket.key, limit, ctx)
      if (hits.kind === 'failed') return portFailed(hits)
      if (hits.kind === 'content')
        for (const h of hits.value) if (parsePage(h.page)) pages.add(h.page)
    }
    const out: WikiPageFact[] = []
    for (const page of [...pages].sort()) {
      const r = await port.read(page, ctx)
      if (r.kind === 'failed') return portFailed(r)
      if (r.kind === 'absent') continue
      out.push({ page, revision: r.value.revision, content: r.value.content, class: layerOf(page) })
    }
    return sized({ pages: out } as unknown as JsonValue, this.manifest.maxBytes)
  },
}
