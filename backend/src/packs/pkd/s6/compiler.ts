// S6 `pkd/compiler/doc-change` (PKD §6.2, K-378, F-225). The doc-writer leaves the new page contents
// under `docs/` and lists them in result.json:
//   { "docs": { "nothingToWrite"?: true, "dropped"?: [{subject, because}],
//               "pages": [{ "page": "<wiki>:<slug>", "file"?: "<path under docs/>", "base"?: "<revision>",
//                           "kind"?: "added" | "modified" | "removed" }] } }
// `nothingToWrite: true` is a legal Artifact (UC-S6-9), not a failure. A listed page whose file is
// missing, or a file under docs/ no page names, is refused entry by entry, never guessed.
import type { CompilerManifest, CompilerPlugin, JsonValue, Refusal } from '../../../visit/ph/sdk'
import { isObj, manifestOf } from '../../lib/plugin'
import {
  DOC_CHANGE,
  lineDelta,
  parsePage,
  wikiPagesOf,
  type DocChange,
  type DocPage,
} from './lib/doc'

const decoder = new TextDecoder('utf-8', { fatal: false })

export const DOC_CHANGE_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkd/compiler/doc-change'),
  compile({ deliverable, facts }) {
    const rj = isObj(deliverable.resultJson) ? deliverable.resultJson : {}
    const docs = isObj(rj.docs) ? rj.docs : null
    if (!docs)
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: 'result.json has no "docs" object' },
      }
    const dropped = (Array.isArray(docs.dropped) ? docs.dropped : [])
      .filter((d): d is Record<string, JsonValue> => isObj(d) && typeof d.subject === 'string')
      .map((d) => ({
        subject: d.subject as string,
        because: typeof d.because === 'string' ? d.because : '',
      }))
    const current = new Map((wikiPagesOf(facts) ?? []).map((p) => [p.page, p]))
    const refusals: Refusal[] = []
    const pages: DocPage[] = []
    const used = new Set<string>()
    for (const raw of Array.isArray(docs.pages) ? docs.pages : []) {
      if (!isObj(raw) || typeof raw.page !== 'string' || !parsePage(raw.page)) {
        refusals.push({
          entry: JSON.stringify(raw).slice(0, 200),
          reason: 'not a "<wiki>:<slug>" page entry',
        })
        continue
      }
      const page = raw.page
      const cur = current.get(page)
      const kind: DocPage['kind'] =
        raw.kind === 'removed'
          ? 'removed'
          : raw.kind === 'added'
            ? 'added'
            : cur || raw.base
              ? 'modified'
              : 'added'
      const base = typeof raw.base === 'string' ? raw.base : (cur?.revision ?? null)
      if (kind === 'removed') {
        pages.push({ page, kind, content: '', base, removedLines: null, addedLines: 0 })
        continue
      }
      const file = `docs/${typeof raw.file === 'string' ? raw.file : `${parsePage(page)!.slug}.md`}`
      const bytes = deliverable.files.get(file)
      if (!bytes) {
        refusals.push({ entry: page, reason: `${file} is missing from the deliverable` })
        continue
      }
      used.add(file)
      const content = decoder.decode(bytes)
      // Measured against the page as the wiki holds it; unmeasurable (no current copy) stays null
      // for a modification, which the class decision reads as a removal (UC-KNOW-12).
      const delta = cur ? lineDelta(cur.content, content) : null
      const declared = typeof raw.removedLines === 'number' ? raw.removedLines : null
      pages.push({
        page,
        kind,
        content,
        base,
        removedLines: kind === 'added' ? 0 : (delta?.removed ?? declared),
        addedLines: delta?.added ?? content.split('\n').length,
      })
    }
    for (const f of deliverable.files.keys()) {
      if (f.startsWith('docs/') && !used.has(f))
        refusals.push({ entry: f, reason: 'no page in result.json names this file' })
    }
    const nothingToWrite = docs.nothingToWrite === true && pages.length === 0
    if (!nothingToWrite && pages.length === 0 && refusals.length === 0) {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: 'result.json lists no page and does not say nothingToWrite' },
      }
    }
    const body: DocChange = { nothingToWrite, pages, dropped }
    return {
      kind: 'compiled',
      artifacts: [
        { type: DOC_CHANGE as never, body: body as unknown as JsonValue, files: [...used] },
      ],
      refusals,
    }
  },
}
