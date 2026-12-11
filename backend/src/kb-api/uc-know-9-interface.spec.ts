import { NotFoundException, UnauthorizedException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { InMemoryKbStore } from '../core/kb/in-memory-kb-store'
import { KbIndex } from '../core/kb/kb-index'
import { parseGitlabWikiWriterConfig } from '../core/kb/write/gitlab-wiki-writer'
import { DEFAULT_LAYER_RULES } from '../core/kb/write/layer'
import { KbStoreWriteCorpus, wikiDocumentId } from '../core/kb/write/write-corpus'
import { KbController } from './kb.controller'

// `UC-KNOW-9`, second scenario: "Given a session hook that needs a memory page / When the hook runs
// / Then the hook reads the page over the workbench interface / And the hook holds no credential of
// its own" (know-knowledge-and-context-architecture.md:245-250).
//
// The claim lives here rather than under `core/kb/write/` because the interface the scenario names
// IS a route: `GET /api/kb/memory` on `KbController`. The hook itself lives in `agentkit` and belongs
// to `WP-39.7`; what this package owns is the server side of that sentence, an interface that serves
// a memory page and a credential that never leaves the server (plan section 3).
//
// **The honest state of the route today, stated where somebody could otherwise mistake this claim
// for a working feature: no source reader ingests a wiki yet, so on a real deployment this route
// 404s for every page** (`write-corpus.ts:19-28`, `kb.controller.ts` above `memory`). The page is
// therefore seeded into the store below, the way the wiki source reader will write it once there is
// one. That does not weaken the claim, because the scenario is not about a page existing: what it
// asserts is WHO NEEDS A CREDENTIAL, and the answer is the same whether the store holds one page or
// a thousand. What would be dishonest is a claim that a hook can fetch a real wiki page today, and
// nothing below says that.

const WIKI = 'general-wiki'
const PAGE = 'memory.md'
const BODY = '# Memory\n\nSEPA is a mandate, and every session reads this page at its start.\n'
// The hook's OWN identity, and the only credential in the request. It is a workbench bearer, not a
// wiki token: it cannot reach `gitlab.example.com` at all, which is the difference the scenario is about.
const HOOK_TOKEN = 'tok-session-hook'
const HOOK_BEARER = `Bearer ${HOOK_TOKEN}`

// One stored wiki page, as the wiki source reader will write it: a page is `wiki:<wiki>/<page
// path>` (`write-corpus.ts`'s `WIKI_ID_PREFIX`). The id comes from `wikiDocumentId` rather than
// from a string literal, because a second spelling of it would make this claim pass against a page
// the gate would never have judged.
async function seedWikiPage(store: InMemoryKbStore, wiki: string, page: string): Promise<string> {
  const id = wikiDocumentId(wiki, page)
  await store.upsert({
    id,
    source: 'gitlab',
    url: `https://gitlab.example.com/${wiki}/-/wikis/${page}`,
    title: { de: page, en: page, zh: page },
    sourceLang: 'en',
    contentHash: `hash-${page}`,
    sourceLastModified: '2026-09-09T00:00:00.000Z',
    ingestedAt: '2026-09-09T00:00:00.000Z',
    tombstoned: false,
    chunks: [
      {
        id: `${id}#0`,
        documentId: id,
        anchor: page,
        ordinal: 0,
        content: BODY,
        tokens: [],
        embedding: [],
      },
    ],
  })
  return id
}

// The seven collaborators this route does not reach, handed in as `undefined` deliberately rather
// than as doubles, which is an assertion rather than a shortcut: were this route ever to grow a
// second reader, an answer generator or, worst of all, a wiki client of its own, the claim would
// crash on one of these instead of quietly proving something else. `as never` is the same escape
// `kb.controller.spec.ts` uses for a collaborator a case does not exercise.
const NOT_REACHED = undefined as never

// The use-case claim runner (harness/uc-runner) was removed with the old harness (P0); the claim is a
// plain test named after its use-case, scenario anchor and wording.
const ucScenario = (
  claim: { uc: string; anchor: string; scenario: string },
  fn: () => Promise<void>,
): void => it(`${claim.uc} [${claim.anchor}] ${claim.scenario}`, fn)

ucScenario(
  {
    uc: 'UC-KNOW-9',
    anchor: 'da32862c',
    scenario: 'A session hook reaches the wiki over the interface only',
  },
  async () => {
    const store = new InMemoryKbStore(new KbIndex())
    const audit = new AuditStore()
    const governance = new GovernanceService(audit)
    const auth = new AuthService()
    auth.register(HOOK_TOKEN, { username: 'session-hook', role: 'DE Developer', side: 'DE' })
    const controller = new KbController(
      auth,
      governance,
      NOT_REACHED,
      NOT_REACHED,
      NOT_REACHED,
      NOT_REACHED,
      NOT_REACHED,
      NOT_REACHED,
      NOT_REACHED,
      // The SAME reader the draft chain and the event backstop use, over the same store, so this
      // route cannot answer with a page assembled differently from the one the gate judged
      // (`write-corpus.ts`'s `WriteCorpusPort`).
      new KbStoreWriteCorpus(store, DEFAULT_LAYER_RULES),
    )

    await seedWikiPage(store, WIKI, PAGE)

    // "Then the hook reads the page over the workbench interface." The call carries the hook's own
    // bearer and nothing else. There is no third thing it could carry: the route's parameters are
    // the wiki, the page and the caller's authorization, so a wiki credential has nowhere to travel
    // even if the hook had one.
    const served = await controller.memory(WIKI, PAGE, HOOK_BEARER)
    expect(served).toEqual({
      wiki: WIKI,
      page: PAGE,
      // From the PATH by `layer.ts` and never from the page's own front matter, which is what stops
      // a page from declaring itself out of the forced confirmation of `UC-KNOW-12`
      // (`layer.ts:9-17`). The general wiki's `memory.md` is L1.
      layer: 'L1',
      content: BODY,
    })

    // "And the hook holds no credential of its own", read off what the interface hands back: the
    // page, its layer and where it came from, and not one field a hook could keep, replay or leak.
    // Asserted on the KEY SET rather than by naming absentees, because the failure this closes is a
    // field somebody ADDS later, and no list of names can anticipate it.
    expect(Object.keys(served).sort()).toEqual(['content', 'layer', 'page', 'wiki'])

    // The hook authenticates as ITSELF, at the front of the governance envelope and before any
    // read, and the read is audited under the hook's own username: a session start that injects a
    // memory page leaves the same trace as a person browsing it.
    expect(audit.list({ action: 'kb.memory' })).toHaveLength(1)
    expect(audit.list({ action: 'kb.memory' })[0].actor).toBe('session-hook')
    expect(() => controller.memory(WIKI, PAGE, undefined)).toThrow(UnauthorizedException)

    // And the caller could not have reached the wiki itself, in the two ways that matters.
    //
    // First, the route reads through the KB STORE and never over the network: the page it answered
    // with is the stored document, so tombstoning that document is enough to make the same call
    // 404. A route that fetched the wiki would still have found the page, and a hook that could
    // fetch the wiki would need a credential for it.
    await store.tombstone(wikiDocumentId(WIKI, PAGE), '2026-09-09T01:00:00.000Z')
    await expect(controller.memory(WIKI, PAGE, HOOK_BEARER)).rejects.toThrow(NotFoundException)

    // Second, the wiki secret lives ONLY in the server's configuration. The write channel is bound
    // from the deployment's own environment and from nothing a caller can influence, and a
    // deployment that configures none gets no writer at all rather than one that reads a credential
    // from somewhere else (`gitlab-wiki-writer.ts:88-96`, plan decision 1). So there is no path by
    // which a hook could come to hold the credential: the only thing that has it is the process.
    expect(parseGitlabWikiWriterConfig(() => undefined)).toBeNull()
    const fromServerEnv: Record<string, string> = {
      KB_WIKI_BASE_URL: 'https://gitlab.example.com',
      KB_WIKI_WRITE_ROOT: '/srv/kb-writer',
      KB_WIKI_WRITE_TOKEN: 'write-token-9c1f',
      KB_WRITE_GRANT_SECRET: 'the-wiki-write-secret',
    }
    expect(parseGitlabWikiWriterConfig((key) => fromServerEnv[key])?.token).toBe('write-token-9c1f')
  },
)
