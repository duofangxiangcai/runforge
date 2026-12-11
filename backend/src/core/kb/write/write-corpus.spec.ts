import { parseFrontMatter, type PageFacts } from '../front-matter'
import { InMemoryKbStore } from '../in-memory-kb-store'
import type { KbChunk, KbDocument } from '../kb-shape'
import type { KbStore } from '../kb-store'
import type { LayerRule } from './layer'
import {
  KbStoreWriteCorpus,
  LOWER_LAYER_BUDGET_CHARS,
  lowerLayerPages,
  pageOfWikiDocumentId,
  pathOfIngestedDocumentId,
  wikiDocumentId,
  WIKI_ID_PREFIX,
} from './write-corpus'

// The one reader of a stored wiki page (WP-39.6): the corpus the duplicate check compares a draft
// against, which is D4's fourth input, and the single landed page D7's backstop judges.
//
// What this file has to prove is not that a mapping works. It is that the LIST is the right list,
// because `checkLiteralDuplicate` answers "no duplicate" for every page the corpus does not carry
// (`checks/literal-duplicate.ts:103-135`): a corpus that silently dropped the guideline pages would
// report a clean draft for a rule copied straight out of one, and the finding `UC-KNOW-28` exists
// for would never be raised. So every skip in here is asserted for its reason, not for its shape.
//
// The layer travels with the page for the same reason: the duplicate check compares ACROSS layers
// and skips two pages inside one layer, so a corpus page carrying the wrong layer is a comparison
// that never happens.

const INGESTED_AT = '2026-09-09T08:00:00.000Z'

function chunkOf(documentId: string, ordinal: number, content: string): KbChunk {
  return {
    id: `${documentId}#${ordinal}`,
    documentId,
    anchor: `section-${ordinal}`,
    ordinal,
    content,
    tokens: content.toLowerCase().split(' '),
    embedding: [0],
  }
}

// A stored document, chunked the way the ingest path chunks one: the page's text in ordinal order,
// with the front matter NOT in the chunks and its fields on `facts` instead. That is what
// `chunking.ts` does to a page on the way in (`kb-shape.ts:88-105` carries the result), and it is
// the whole reason this reader has to render the declaration back out.
function documentOf(
  id: string,
  contents: string[],
  source = 'wiki',
  facts?: PageFacts,
): KbDocument {
  return {
    id,
    source,
    url: `https://wiki.example/${id}`,
    title: { de: id, en: id, zh: id },
    sourceLang: 'en',
    contentHash: `hash-${id}`,
    sourceLastModified: INGESTED_AT,
    ingestedAt: INGESTED_AT,
    tombstoned: false,
    chunks: contents.map((content, index) => chunkOf(id, index, content)),
    facts,
  }
}

async function storeWith(...documents: KbDocument[]): Promise<InMemoryKbStore> {
  const store = new InMemoryKbStore()
  for (const document of documents) {
    await store.upsert(document)
  }
  return store
}

describe('KbStoreWriteCorpus', () => {
  it('yields the live pages of the requested wiki, each with the layer its path gives it', async () => {
    const store = await storeWith(
      documentOf('wiki:general-wiki/memory.md', ['the global memory page']),
      documentOf('wiki:general-wiki/guidelines/node.md', ['the node guideline']),
      documentOf('wiki:general-wiki/notes/retro.md', ['a note nobody governs']),
    )

    expect(await new KbStoreWriteCorpus(store).pages(['general-wiki'])).toEqual([
      {
        wiki: 'general-wiki',
        path: 'memory.md',
        layer: 'L1',
        content: 'the global memory page',
      },
      {
        wiki: 'general-wiki',
        path: 'guidelines/node.md',
        layer: 'L3',
        content: 'the node guideline',
      },
      {
        wiki: 'general-wiki',
        path: 'notes/retro.md',
        layer: 'L5',
        content: 'a note nobody governs',
      },
    ])
  })

  it('renders the stored declaration back into the page, because the ingest path strips it out', async () => {
    // THE FAIL-OPEN CASE OF THIS FILE. The mechanical checks parse a page: the copy-state check
    // reads the block to see the silent fork of `UC-KNOW-6` ("A page that declares neither state is
    // the silent fork this rule prevents",
    // know-knowledge-and-context-architecture.md:146-147), and the code-path-record check reads it
    // to see the record that "Every write path to L2, L3 and L5 owes" (`:646-649`). The ingest path
    // strips the block out of the chunks and carries the fields on `KbDocument.facts`, so a page
    // read back out of the store no longer carries its own declaration AS TEXT. A reader that hands
    // the chunks over unchanged therefore shows every check a page that declares nothing: the
    // silent-fork finding becomes unreachable, and the record finding fires on a page that carries
    // its record. Both directions are wrong, and the first one is the hole.
    const facts: PageFacts = {
      copyState: 'migrated',
      origin: 'https://confluence.internal/display/ENG/node',
      codePaths: [{ repo: 'ai-workbench', glob: 'backend/src/**' }],
    }
    const store = await storeWith(
      documentOf('wiki:general-wiki/guidelines/node.md', ['the node guideline'], 'wiki', facts),
    )

    const [page] = await new KbStoreWriteCorpus(store).pages(['general-wiki'])

    // Asserted through the parser rather than as bytes, because what has to hold is that a CHECK
    // reads the declaration back, and every check reads it with `parseFrontMatter`.
    const parsed = parseFrontMatter(page.content)
    expect(parsed.facts).toEqual(facts)
    expect(parsed.malformed).toBe(false)
    // And the prose survives underneath it, so the duplicate check still compares the page's lines.
    expect(parsed.body).toBe('the node guideline')
  })

  it('skips a document that is not a page of the requested wiki', async () => {
    // Three different skips, and each one of them is a page that must not reach the duplicate
    // check as if it were part of THIS wiki. The project wiki's `memory.md` is the sharpest of the
    // three: it is a real wiki page, it is L2 rather than L1, and comparing a draft against it
    // would report every project fact as a duplicate of a general one.
    const store = await storeWith(
      documentOf('wiki:general-wiki/memory.md', ['the global memory page']),
      documentOf('wiki:ai-workbench/memory.md', ['the project memory page']),
      documentOf('gitlab:workbench-demo/ai-workbench/README.md', ['a repository file']),
      documentOf('confluence:billing/sepa-mandate', ['a helpdesk article']),
    )

    const corpus = new KbStoreWriteCorpus(store)
    expect((await corpus.pages(['general-wiki'])).map((page) => page.path)).toEqual(['memory.md'])
    expect(await corpus.pages(['ai-workbench'])).toEqual([
      {
        wiki: 'ai-workbench',
        path: 'memory.md',
        layer: 'L2',
        content: 'the project memory page',
      },
    ])
  })

  it('skips a tombstoned page, because a deleted page is nothing to be a duplicate of', async () => {
    const store = await storeWith(
      documentOf('wiki:general-wiki/notes/gone.md', ['text that was deleted']),
      documentOf('wiki:general-wiki/notes/here.md', ['text that is still there']),
    )
    await store.tombstone('wiki:general-wiki/notes/gone.md', INGESTED_AT)

    expect(
      (await new KbStoreWriteCorpus(store).pages(['general-wiki'])).map((p) => p.path),
    ).toEqual(['notes/here.md'])
  })

  it('skips a document whose id names no page inside the wiki', async () => {
    // `wiki:general-wiki` names the wiki itself and `wiki:general-wiki/` names an empty path.
    // Neither is a page, and either one reaching the list would put a corpus page with an empty
    // path in front of the duplicate check, which compares by (wiki, path) to decide that a page is
    // not being compared against itself (`checks/literal-duplicate.ts:114-116`).
    const store = await storeWith(
      documentOf('wiki:general-wiki', ['not a page']),
      documentOf('wiki:general-wiki/', ['not a page either']),
      documentOf('wiki:general-wiki/notes/real.md', ['a real page']),
    )

    expect(
      (await new KbStoreWriteCorpus(store).pages(['general-wiki'])).map((p) => p.path),
    ).toEqual(['notes/real.md'])
  })

  it('reads the page id and not the source field, so a page keeps its layer whoever ingested it', async () => {
    // `KbSource` is deliberately relaxed so a plugin KB contributes its own source id
    // (`kb-shape.ts:10-12`), which makes the source a value nobody can enumerate and therefore a
    // value this filter must not depend on. The id prefix is what the wiki reader writes, so it is
    // what decides.
    const store = await storeWith(
      documentOf('wiki:general-wiki/guidelines/node.md', ['the node guideline'], 'plugin-kb'),
    )

    expect(await new KbStoreWriteCorpus(store).pages(['general-wiki'])).toEqual([
      {
        wiki: 'general-wiki',
        path: 'guidelines/node.md',
        layer: 'L3',
        content: 'the node guideline',
      },
    ])
  })

  it('reassembles a page from its chunks in ordinal order, joined by a blank line', async () => {
    // The store holds chunks and the check reads a page, so the order is this port's to restore.
    // Ordinal order rather than the order the store happens to hand them over in: a page whose
    // paragraphs arrive shuffled would compare line by line all the same, but the DETAIL of a
    // finding quotes the line and its neighbours are what an agent reads to decide which copy is
    // canonical (`UC-KNOW-28`).
    const document = documentOf('wiki:general-wiki/notes/order.md', ['first', 'second', 'third'])
    const store = await storeWith({
      ...document,
      chunks: [document.chunks[2], document.chunks[0], document.chunks[1]],
    })

    expect((await new KbStoreWriteCorpus(store).pages(['general-wiki']))[0].content).toBe(
      'first\n\nsecond\n\nthird',
    )
  })

  it('takes the layer rules it was given, so the corpus and the checks read one table', async () => {
    // The rule table is configurable (`KB_WRITE_LAYER_RULES`, `layer.ts:19-21`). If this port kept
    // the built-in table while the gate used the configured one, the duplicate check would compare
    // a drafted L3 page against a corpus page it believes is L5, and the two-pages-in-one-layer
    // skip would stop skipping. So the table is threaded through rather than defaulted here.
    const rules: readonly LayerRule[] = [
      { wiki: '*', pathPrefix: 'rules/', layer: 'L3' },
      { wiki: '*', pathPrefix: 'guidelines/', layer: 'L5' },
    ]
    const store = await storeWith(
      documentOf('wiki:general-wiki/rules/node.md', ['a rule']),
      documentOf('wiki:general-wiki/guidelines/node.md', ['not a rule any more']),
    )

    expect(
      (await new KbStoreWriteCorpus(store, rules).pages(['general-wiki'])).map((p) => p.layer),
    ).toEqual(['L3', 'L5'])
  })

  it('builds pages with real bodies from a store whose liveDocuments() carries no chunks', async () => {
    // The production split: `PgVectorKbStore.liveDocuments()` answers `this.rowToDoc(r, [])` for
    // every row -- no chunk bodies, "the consumers of this method render/browse titles, they don't
    // need chunk content" -- while `get(id)` loads the chunk rows for one document
    // (`pgvector-kb-store.ts`). `InMemoryKbStore` cannot reproduce that gap on its own: both of its
    // methods answer the SAME stored document, chunks included. So the fake store below plays the
    // two apart on purpose, the way `PgVectorKbStore` actually does: `liveDocuments()` answers a
    // chunk-less copy, `get()` answers the real one.
    const backing = await storeWith(
      documentOf('wiki:general-wiki/notes/real.md', ['hello, this is the real body']),
    )
    const chunklessListing: KbStore = {
      upsert: (document) => backing.upsert(document),
      tombstone: (id, at) => backing.tombstone(id, at),
      get: (id) => backing.get(id),
      liveDocuments: async () =>
        (await backing.liveDocuments()).map((document) => ({ ...document, chunks: [] })),
      liveDocumentCount: () => backing.liveDocumentCount(),
      hasLiveDocumentWithIdPrefix: (prefix, filter) =>
        backing.hasLiveDocumentWithIdPrefix(prefix, filter),
      indexVersion: () => backing.indexVersion(),
      asOf: () => backing.asOf(),
      searchCandidates: (query, filter, limit) => backing.searchCandidates(query, filter, limit),
    }

    const pages = await new KbStoreWriteCorpus(chunklessListing).pages(['general-wiki'])

    expect(pages[0].content).toContain('hello, this is the real body')
  })

  it('answers an empty list for a wiki nothing has ingested', async () => {
    // This is the honest state of every deployment today: no source reader ingests a wiki, so the
    // duplicate check finds nothing in production and is proven by its own unit tests over
    // fixtures. Asserted rather than left implicit, because the empty list must be an empty list
    // and not a rejection: the gate reads the corpus on every draft, and a throw here would take
    // the whole write path down for the absence of a reader nobody has written yet.
    const store = await storeWith()
    expect(await new KbStoreWriteCorpus(store).pages(['general-wiki'])).toEqual([])
  })
})

describe('KbStoreWriteCorpus.pages and the ingested repository documents (UC-KNOW-21)', () => {
  it("reads the documents ingested from the wiki project's repository as ingested L5 pages", async () => {
    const store = await storeWith(
      documentOf('wiki:workbench-demo/ai-workbench/notes.md', ['a wiki page']),
      documentOf(
        'gitlab:workbench-demo/ai-workbench/docs/runbooks/deploy',
        ['a runbook'],
        'gitlab',
      ),
      documentOf('gitlab:workbench-demo/other/docs/x', ['another project'], 'gitlab'),
    )
    expect(await new KbStoreWriteCorpus(store).pages(['workbench-demo/ai-workbench'])).toEqual([
      {
        wiki: 'workbench-demo/ai-workbench',
        path: 'notes.md',
        layer: 'L5',
        content: 'a wiki page',
      },
      {
        wiki: 'workbench-demo/ai-workbench',
        path: 'docs/runbooks/deploy',
        layer: 'L5',
        content: 'a runbook',
        ingested: true,
      },
    ])
  })

  it('answers null for an id that is no ingested document of the wiki project', () => {
    expect(pathOfIngestedDocumentId('workbench-demo/a', 'gitlab:workbench-demo/a/docs/x')).toBe(
      'docs/x',
    )
    expect(
      pathOfIngestedDocumentId('workbench-demo/a', 'gitlab:workbench-demo/ab/docs/x'),
    ).toBeNull()
    expect(pathOfIngestedDocumentId('workbench-demo/a', 'wiki:workbench-demo/a/docs/x')).toBeNull()
    expect(pathOfIngestedDocumentId('workbench-demo/a', 'gitlab:workbench-demo/a/')).toBeNull()
  })
})

describe('KbStoreWriteCorpus.pages over more than one wiki', () => {
  // Why the list exists at all: the layer architecture puts the two halves of the duplicate it
  // worries about most in DIFFERENT wikis. The general rules and the global memory page are in
  // `general-wiki`, a project's own L2, L3 and L5 pages are in that project's wiki, and "a project
  // page that merely restates a general rule is a defect, not emphasis"
  // (`docs/knowledge-layers.md`, "General wiki or project wiki"). While this port read one wiki, no
  // corpus read could see both sides of that case.
  it('reads both wikis in one store pass and never a page of a third', async () => {
    // ONE pass is asserted rather than described, because the alternative implementation (a read per
    // wiki) is the obvious one and it walks the whole live index once per wiki. The counter sits on
    // the store, so it counts what the port actually asked for.
    let passes = 0
    const store = await storeWith(
      documentOf('wiki:general-wiki/guidelines/node.md', ['the general node rule']),
      documentOf('wiki:ai-workbench/memory.md', ['the project memory page']),
      documentOf('wiki:sampleapp-core/memory.md', ['a third project nobody asked about']),
    )
    // A recording pass-through rather than a stub, so the real store answers and the wrapper only
    // says how often it was asked. The same shape `wiki-event.service.spec.ts` uses for the same
    // reason: a stub would let this case pass while the reader read something else.
    const counted: KbStore = {
      upsert: (document) => store.upsert(document),
      tombstone: (id, at) => store.tombstone(id, at),
      get: (id) => store.get(id),
      liveDocuments: () => {
        passes += 1
        return store.liveDocuments()
      },
      liveDocumentCount: () => store.liveDocumentCount(),
      hasLiveDocumentWithIdPrefix: (prefix, filter) =>
        store.hasLiveDocumentWithIdPrefix(prefix, filter),
      indexVersion: () => store.indexVersion(),
      asOf: () => store.asOf(),
      searchCandidates: (query, filter, limit) => store.searchCandidates(query, filter, limit),
    }

    const pages = await new KbStoreWriteCorpus(counted).pages(['ai-workbench', 'general-wiki'])

    // Document order, not wiki order: the duplicate check's finding order follows corpus page order
    // (`checks/literal-duplicate.ts`), so grouping by wiki would reorder findings for no reason.
    expect(pages).toEqual([
      {
        wiki: 'general-wiki',
        path: 'guidelines/node.md',
        layer: 'L3',
        content: 'the general node rule',
      },
      {
        wiki: 'ai-workbench',
        path: 'memory.md',
        layer: 'L2',
        content: 'the project memory page',
      },
    ])
    expect(passes).toBe(1)
  })

  it('does not return a page twice when the same wiki is named twice', async () => {
    // A doubled corpus page is a DOUBLED FINDING, not a harmless repeat: the duplicate check emits
    // one finding per other page, on purpose, because "the same line sitting in two other layers is
    // two separate canonical-copy questions" (`checks/literal-duplicate.ts`). It therefore cannot
    // tell one page listed twice from two pages, and the agent would be handed the same
    // canonical-copy question twice. `comparableWikis` already collapses the equal case, and this
    // asserts the invariant of the LIST rather than that one function's behaviour.
    const store = await storeWith(documentOf('wiki:general-wiki/memory.md', ['the global memory']))

    expect(await new KbStoreWriteCorpus(store).pages(['general-wiki', 'general-wiki'])).toEqual([
      { wiki: 'general-wiki', path: 'memory.md', layer: 'L1', content: 'the global memory' },
    ])
  })

  it('reads one document as a page of the FIRST wiki that claims it, never as two pages', async () => {
    // A wiki is a GitLab project path and can itself carry a slash, so one id can be read as a page
    // of two wikis when one wiki's path is a prefix of the other's. Both readings reaching the
    // corpus would hand the duplicate check the same page under two identities, and since it skips a
    // page against ITSELF by (wiki, path) (`checks/literal-duplicate.ts:114-116`), the second
    // identity would not be skipped: a drafted page would be reported as a duplicate of itself.
    const store = await storeWith(
      documentOf('wiki:workbench-demo/general-wiki/memory.md', ['the global memory page']),
    )

    expect(
      await new KbStoreWriteCorpus(store).pages(['workbench-demo/general-wiki', 'example']),
    ).toEqual([
      {
        wiki: 'workbench-demo/general-wiki',
        path: 'memory.md',
        // L2 rather than L1: `GENERAL_WIKI` is the bare name `general-wiki` and this wiki is
        // addressed by its path with namespace, so the L1 row of the default table does not claim
        // it. That is the same mismatch `comparableWikis` documents, seen from the layer side, and
        // it is asserted here rather than smoothed over.
        layer: 'L2',
        content: 'the global memory page',
      },
    ])
  })

  it('answers an empty list for an empty wiki list, rather than every page in the store', async () => {
    // The direction that must not be convenient. An empty list means "compare against nothing", and
    // a reader that treated it as "no filter" would hand the duplicate check every wiki page the
    // store holds, including every project's copy of `memory.md`, which is a finding on every draft.
    const store = await storeWith(documentOf('wiki:general-wiki/memory.md', ['the global memory']))

    expect(await new KbStoreWriteCorpus(store).pages([])).toEqual([])
  })
})

describe('KbStoreWriteCorpus.page, the single reader of one stored page', () => {
  // The case the collapse exists for. `pages()` feeds the duplicate check its corpus and `page()`
  // feeds the event backstop the page that landed, and until this reader had both, the backstop
  // assembled its own: one of the two rendered the stored declaration back into the page and the
  // other did not, so the same document declared its copy state and its code-path record to one
  // reader and declared nothing to the other. Equality of the two answers is the property that
  // cannot drift again, so it is asserted on the whole object rather than on a field of it.
  it('answers the same CorpusPage through pages() and page() for the same document', async () => {
    const store = await storeWith(
      documentOf('wiki:general-wiki/guidelines/node.md', ['a rule', 'and its reason'], 'wiki', {
        copyState: 'migrated',
        codePaths: [{ repo: 'ai-workbench', glob: 'backend/src/**' }],
      }),
    )
    const corpus = new KbStoreWriteCorpus(store)

    const [listed] = await corpus.pages(['general-wiki'])
    expect(await corpus.page('general-wiki', 'guidelines/node.md')).toEqual(listed)
  })

  it('answers the page of the requested wiki and never a page of the same path in another', async () => {
    // A chain is bound to one wiki (plan 5.1 point 4) and `memory.md` exists in every project wiki
    // as its L2 page. A reader that matched a path across wikis would hand the backstop a DIFFERENT
    // page than the one that landed, so a raw edit in one wiki would be judged against a clean page
    // in another: the checks would pass and the report would stay empty. That is the fail-open
    // direction, and it is why the id is built from the (wiki, path) pair rather than searched for.
    const store = await storeWith(
      documentOf('wiki:general-wiki/memory.md', ['the global memory page']),
      documentOf('wiki:ai-workbench/memory.md', ['the project memory page']),
    )
    const corpus = new KbStoreWriteCorpus(store)

    expect(await corpus.page('general-wiki', 'memory.md')).toEqual({
      wiki: 'general-wiki',
      path: 'memory.md',
      layer: 'L1',
      content: 'the global memory page',
    })
    expect(await corpus.page('ai-workbench', 'memory.md')).toEqual({
      wiki: 'ai-workbench',
      path: 'memory.md',
      layer: 'L2',
      content: 'the project memory page',
    })
  })

  it('answers nothing for a path that tries to climb out of its wiki', async () => {
    // The other half of the same hole. `layer.ts` deliberately does not resolve `..`
    // (`layer.ts:23-27`), and neither does this reader: the id is the pair concatenated, so a path
    // carrying a climb matches no stored id at all instead of reaching the wiki next door.
    const store = await storeWith(documentOf('wiki:ai-workbench/memory.md', ['the project page']))

    expect(
      await new KbStoreWriteCorpus(store).page('general-wiki', '../ai-workbench/memory.md'),
    ).toBeUndefined()
  })

  it('answers nothing for a page the store does not hold, rather than an empty page', async () => {
    // Undefined and not an empty `CorpusPage`. An empty page is a page that passes every check that
    // reads its text, so a store that has not caught up with a create (the re-index is a queue
    // trigger and does not finish first, `refresh-queue.ts:38-44`) would read as a clean landed
    // page. The caller has to be able to tell "nothing to check" from "checked and clean", because
    // the bypass check runs either way and the mechanical ones cannot.
    const store = await storeWith(documentOf('wiki:general-wiki/notes/here.md', ['a page']))

    expect(
      await new KbStoreWriteCorpus(store).page('general-wiki', 'notes/gone.md'),
    ).toBeUndefined()
  })

  it('answers nothing for a tombstoned page, the same skip pages() makes', async () => {
    // `pages()` gets this from `liveDocuments()` (`kb-index.ts:62-66`) and `page()` reads one
    // document by id, so the tombstone has to be honoured here explicitly or the two readers would
    // disagree about whether a deleted page still exists.
    const store = await storeWith(documentOf('wiki:general-wiki/notes/gone.md', ['deleted text']))
    await store.tombstone('wiki:general-wiki/notes/gone.md', INGESTED_AT)

    expect(
      await new KbStoreWriteCorpus(store).page('general-wiki', 'notes/gone.md'),
    ).toBeUndefined()
  })

  it('answers nothing for the empty path, which names the wiki and not a page in it', async () => {
    const store = await storeWith(documentOf('wiki:general-wiki/', ['not a page']))

    expect(await new KbStoreWriteCorpus(store).page('general-wiki', '')).toBeUndefined()
  })
})

describe('the wiki document id', () => {
  // One prefix, one way to write an id and one way to read it back, exported because the wiki
  // reader that will WRITE these ids, the corpus that lists them and the backstop that looks one up
  // are three places that would otherwise each spell `wiki:` for themselves. A second spelling makes
  // the corpus empty and the backstop silent, and both of those failures look exactly like a wiki
  // nobody has ever edited.
  it('reads back the page path of the id it writes, even for a wiki whose own path holds a slash', () => {
    const id = wikiDocumentId('workbench-demo/general-wiki', 'guidelines/node.md')

    expect(id).toBe('wiki:workbench-demo/general-wiki/guidelines/node.md')
    // The requested wiki's own prefix is matched, so everything after it is the page path. Splitting
    // an id at its first slash would answer the wrong wiki and the wrong page for exactly the wikis
    // whose GitLab project path carries one.
    expect(pageOfWikiDocumentId('workbench-demo/general-wiki', id)).toBe('guidelines/node.md')
  })

  it('answers null for an id that names no page of the requested wiki', () => {
    expect(
      pageOfWikiDocumentId('general-wiki', 'gitlab:workbench-demo/ai-workbench/README.md'),
    ).toBeNull()
    expect(pageOfWikiDocumentId('general-wiki', 'wiki:ai-workbench/memory.md')).toBeNull()
    // The wiki itself, and the wiki with a trailing separator. Neither is a page, and either one
    // reaching the corpus would give the duplicate check a page whose (wiki, path) matches nothing,
    // which is the pair it uses to decide a page is not being compared against itself
    // (`checks/literal-duplicate.ts:114-116`).
    expect(pageOfWikiDocumentId('general-wiki', 'wiki:general-wiki')).toBeNull()
    expect(pageOfWikiDocumentId('general-wiki', 'wiki:general-wiki/')).toBeNull()
  })

  it('names the prefix once, so the writer and the readers cannot spell it two ways', () => {
    expect(wikiDocumentId('general-wiki', 'memory.md').startsWith(WIKI_ID_PREFIX)).toBe(true)
  })
})

describe('lowerLayerPages', () => {
  const page = (wiki: string, path: string, layer: 'L1' | 'L2' | 'L3' | 'L5', content = 'x') => ({
    wiki,
    path,
    layer,
    content,
  })

  it('selects L1 and L3 pages, global memory first, and leaves out the changed page and L2/L5', () => {
    const picked = lowerLayerPages(
      [
        page('w', 'guidelines/a.md', 'L3'),
        page('g', 'memory.md', 'L1'),
        page('w', 'memory.md', 'L2'),
        page('w', 'notes.md', 'L5'),
        page('w', 'guidelines/changed.md', 'L3'),
      ],
      { wiki: 'w', paths: ['guidelines/changed.md'] },
    )
    expect(picked.map((p) => `${p.wiki}/${p.path}`)).toEqual(['g/memory.md', 'w/guidelines/a.md'])
  })

  it('stays inside the size budget', () => {
    const big = 'y'.repeat(LOWER_LAYER_BUDGET_CHARS)
    const picked = lowerLayerPages([page('g', 'memory.md', 'L1', big), page('g', 'g.md', 'L3')], {
      wiki: 'w',
      paths: [],
    })
    expect(picked.map((p) => p.path)).toEqual(['memory.md'])
  })
})
