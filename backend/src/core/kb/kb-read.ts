import { continuesSection, isLegacyChunkFormat, joinChunks } from './chunking'
import type { PageFacts } from './front-matter'
import {
  sameTitle,
  type BuiltinKbSource,
  type KbChunk,
  type KbDocument,
  type KbSource,
  type TrilingualTitle,
} from './kb-shape'
import { slug } from './search-hit'

// The KB **read contract** (DESIGN-0003 §Retrieval contract) projected over the existing DESIGN-0014-C
// index. These are the pure pieces — tree build, body reconstruction, content-type pick, anchor
// resolve, contract projection — so the reader/assistant logic is unit-testable without a DOM or a
// running Nest app. The service (`kb-read.service.ts`) and the BFF are thin wrappers over these.
//
// Generality note: the index is source-agnostic, so `browse` simply groups whatever the index holds;
// adding a source (an ingestion adapter) makes its documents appear here with zero change.

export type ContractLang = 'de' | 'en' | 'zh'
export const CONTRACT_LANGS: ContractLang[] = ['de', 'en', 'zh']

// v1 renderer-registry keys (the content-type axis). `mermaid` is one entry (REQ-0010); everything
// else renders as markdown. New types register a renderer without touching consumers.
export type ContractContentType = 'markdown' | 'mermaid'

// A browse-tree node. The standards browser is just one `collection`; here the index is multi-source,
// so the tree groups `source → document`. `label` is the document's title in the reader's language
// (resolved by the consumer) — the node carries the trilingual title so the consumer can relabel
// without a refetch.
export interface KbTreeNode {
  key: string
  type: 'source' | 'folder' | 'document'
  source: KbSource
  title: TrilingualTitle
  documentId?: string
  children?: KbTreeNode[]
}

// The contract document the reader/assistant code against — independent of the index's internal shape.
// `body` holds whatever languages the provider actually has; the real index has the `sourceLang` body
// (reconstructed from its chunks) and trilingual titles, so only `sourceLang` is `authoritative` here.
// A non-source-language body the provider can't supply is simply absent (the reader shows it as
// unavailable) — never silently mislabelled as authoritative.
export interface ContractKbDocument {
  id: string
  source: KbSource
  contentType: ContractContentType
  sourceLang: ContractLang
  title: TrilingualTitle
  body: Partial<Record<ContractLang, string>>
  translations: Partial<Record<ContractLang, 'authoritative' | 'ai-generated'>>
  url: string
  lastModified: string
  asOf: string
  // What the page declares about itself in its front matter, as the ingest parsed it
  // (`KbDocument.facts`). Carried here because THE BODY CANNOT BE PARSED BACK: `buildDocument`
  // strips the whole block before it chunks, so `body` above never holds one, and a consumer that
  // re-parsed the body would read every page as declaring nothing. MEASURED: the documentation
  // agent read `facts.codePaths` off this body for two decisions (which systems a request could
  // mean, and which repositories a code analysis reads), and both were dead for every page of every
  // corpus until this field existed.
  //
  // Absent is the ordinary answer, and it means the page declares nothing rather than that the
  // record could not be read: `ParsedPage.malformed` is not carried into the store and so cannot be
  // carried out of it (`front-matter.ts`, the note on `renderFrontMatter`).
  facts?: PageFacts
}

const SOURCE_LABEL: Partial<Record<BuiltinKbSource, TrilingualTitle>> = {
  gitlab: { de: 'GitLab Wiki', en: 'GitLab wiki', zh: 'GitLab 知识库' },
  confluence: { de: 'Confluence', en: 'Confluence', zh: 'Confluence' },
  erpnext: { de: 'ERPNext', en: 'ERPNext', zh: 'ERPNext' },
}

// Group live documents into a source → document tree (stable order: sources alphabetically, documents
// by id). The standards browser of the demo is the same shape scoped to one collection.
export function buildTree(docs: KbDocument[]): KbTreeNode[] {
  const bySource = new Map<KbSource, KbDocument[]>()
  for (const doc of docs) {
    const list = bySource.get(doc.source) ?? []
    list.push(doc)
    bySource.set(doc.source, list)
  }
  return [...bySource.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, list]) => ({
      key: `source:${source}`,
      type: 'source' as const,
      source,
      title: SOURCE_LABEL[source as BuiltinKbSource] ?? sameTitle(source),
      children: buildFolderTree(source, list),
    }))
}

// Nest a source's documents under their `path` folders (mirroring the source's own structure), so the
// browse tree reflects the repo directories / helpdesk categories instead of one flat list. Documents
// with no path sit at the source root. Ordering is stable: folders first (by name), then documents (by
// id), at every level — a deterministic tree the consumer can relabel and render without resorting.
function buildFolderTree(source: KbSource, docs: KbDocument[]): KbTreeNode[] {
  interface Folder {
    segments: string[]
    folders: Map<string, Folder>
    docs: KbDocument[]
  }
  const root: Folder = { segments: [], folders: new Map(), docs: [] }
  for (const doc of docs) {
    let cursor = root
    for (const segment of doc.path ?? []) {
      let next = cursor.folders.get(segment)
      if (!next) {
        next = { segments: [...cursor.segments, segment], folders: new Map(), docs: [] }
        cursor.folders.set(segment, next)
      }
      cursor = next
    }
    cursor.docs.push(doc)
  }

  const emit = (folder: Folder): KbTreeNode[] => {
    const folderNodes: KbTreeNode[] = [...folder.folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, child]) => ({
        key: `folder:${source}:${child.segments.join('/')}`,
        type: 'folder' as const,
        source,
        title: sameTitle(name),
        children: emit(child),
      }))
    const docNodes: KbTreeNode[] = [...folder.docs]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((doc) => ({
        key: doc.id,
        type: 'document' as const,
        source: doc.source,
        title: doc.title,
        documentId: doc.id,
      }))
    return [...folderNodes, ...docNodes]
  }
  return emit(root)
}

// Reconstruct the document body from its chunks (the index chunks on ingest; the reader wants the
// whole document). `joinChunks` is the inverse of the chunker, so this is the normalized source
// markdown, headings and their levels included.
export function documentBody(doc: KbDocument): string {
  return joinChunks(doc.chunks)
}

// Pick the renderer-registry key for a body. A fenced ```mermaid block means the mermaid renderer
// (REQ-0010); otherwise markdown. Content-type is data, not a branch in the reader.
export function inferContentType(body: string): ContractContentType {
  return /```mermaid/.test(body) ? 'mermaid' : 'markdown'
}

// Resolve a citation anchor to the whole heading SECTION it names (the click-through target, and the
// unit an answer is generated from). A non-matching anchor returns undefined, which the BFF maps to a
// 404; a non-resolving citation is a test failure (the grounding guarantee, DESIGN-0003 §Risks).
//
// Why this is not `chunks.find(...)`. `boundChunkSize` splits a section that is too long for the
// embedder into several chunks that ALL keep the section's anchor (chunking.ts §"a split section's
// pieces all keep its original anchor"), so for any section over 480 characters "the chunk carrying
// this anchor" is not one chunk at all, and the first of them is frequently the bare heading line:
// the split runs on paragraph breaks, and a heading followed by a blank line IS a paragraph.
// MEASURED 2026-09-16 against the running index: the citation route for
// 'SampleApp (Plattform)#Systemüberblick' returned the single word 'Systemüberblick', so the reader's
// click-through into any split section showed a heading and nothing else, and the answer layer
// rehydrating through this function got the same nothing (findings #9, #11, #36, #8).
//
// Only a CONTIGUOUS ordinal run is joined. Two sections of one document can legitimately share an
// anchor (two sibling headings with the same text under the same parent produce the same heading
// path), while the pieces of one split section always sit at consecutive ordinals: `boundChunkSize`
// numbers them sequentially as it emits them. Joining by anchor alone would weld two unrelated
// sections into one citation. Two such sections CAN be adjacent (a first one with no subsections),
// which is why the run also stops at a chunk that opens with its own heading line
// (`continuesSection`).
//
// The result is the section's FIRST piece carrying the section's whole text: `id` and `ordinal` stay
// that piece's, which is what a caller asking where in the document this anchor sits means. The join
// is `documentBody`'s, so the content is the section as the source wrote it.
export function findAnchor(doc: KbDocument, anchor: string): KbChunk | undefined {
  const pieces = sectionPieces(doc, anchor)
  if (pieces.length === 0) {
    return undefined
  }
  // The format is the document's: the pieces of the intro alone carry no heading to read it off.
  return { ...pieces[0], content: joinChunks(pieces, isLegacyChunkFormat(doc.chunks)) }
}

// The chunks of one section, in ordinal order: the first chunk carrying the anchor plus the
// unbroken run of same-anchor chunks that follows it. Chunks are sorted first because the store's
// order is not the document's (the same reason `documentBody` sorts).
//
// The anchor is the heading path or its SLUG. A search hit's citation carries the slug (`toHit`), so
// a click-through or an anchored `kb.read` with the anchor the citation shows names the section by
// it; matched by the path alone, almost every such read missed (L-0154). The path is tried first,
// so a caller passing `via.anchor` keeps the section it named even where another heading slugs to
// the same text.
//
// Repeated headings (L-0157): since chunk format 3 the ingest makes anchors unique by slug (`-1`,
// `-2` on the later twins, `uniqueAnchors` in chunking.ts), so this lookup is exact for new data and
// the first-match rule below only decides for chunks stored before it, where the un-suffixed anchor
// and slug keep naming the first occurrence. That is also why the pgvector path needs nothing here:
// its hit slugs the stored, already unique anchor.
function sectionPieces(doc: KbDocument, anchor: string): KbChunk[] {
  const ordered = [...doc.chunks].sort((a, b) => a.ordinal - b.ordinal)
  const byPath = ordered.findIndex((c) => c.anchor === anchor)
  const start = byPath >= 0 ? byPath : ordered.findIndex((c) => slug(c.anchor) === anchor)
  if (start < 0) {
    return []
  }
  const pieces = [ordered[start]]
  for (const next of ordered.slice(start + 1)) {
    if (!continuesSection(pieces.at(-1)!, next)) {
      break
    }
    pieces.push(next)
  }
  return pieces
}

// Project an index document into the read contract. `asOf` is the index freshness carried through.
export function toContractDoc(doc: KbDocument, asOf: string): ContractKbDocument {
  const body = documentBody(doc)
  return {
    id: doc.id,
    source: doc.source,
    contentType: inferContentType(body),
    sourceLang: doc.sourceLang,
    title: doc.title,
    body: { [doc.sourceLang]: body },
    translations: { [doc.sourceLang]: 'authoritative' },
    url: doc.url,
    lastModified: doc.sourceLastModified,
    asOf,
    // Spread rather than assigned, so a document that declares nothing projects exactly the object
    // it projected before this field existed: an `undefined` key is a key a consumer comparing
    // shapes can see, and this contract is serialized straight onto the read route.
    ...(doc.facts === undefined ? {} : { facts: doc.facts }),
  }
}
