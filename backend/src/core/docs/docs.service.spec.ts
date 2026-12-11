import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DocsGitTimeoutError, DocsRepo } from './docs-repo'
import { DEFAULT_ROUTE_MAX_HITS, DocsService, SOURCES_BUDGET_CHARS } from './docs.service'
import type { DocsSourceConfig } from './docs.types'
import { stubSource, type StubSource } from '../testing/docs-source-stub'

// The two forms an index body can take. `INDEX` is a line parseMarkdownIndex recognizes; `DIALECT`
// is the kind it **silently drops** (toc-index.spec.ts pins down all three forms of dropped line,
// and this repository's own docs/design/index.md is exactly that dialect).
// Why the latter exists: when a non-empty index parses to 0 entries, the service must say degraded
// instead of letting it look like "the specification does not mention it".
const INDEX = '- [Git convention](git-convention.md) — Conventional Commits'
const DIALECT = '# Index\n\n- [DESIGN-0014](mcp-gateway.md) · siblings: [gov](gov.md)'

describe('DocsService.sources', () => {
  it('reports every source with its commit sha (design §9)', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    expect(await svc.sources()).toEqual({
      sources: [{ id: 'standards', label: 'standards label', sha: 'sha-standards', index: INDEX }],
    })
  })

  it('still lists a source whose index cannot be read, marked degraded', async () => {
    const broken = stubSource('pk', INDEX)
    broken.repo.readFile.mockRejectedValue(new Error('boom'))
    const svc = new DocsService([stubSource('standards', INDEX), broken])
    const out = await svc.sources()
    // The listing is not all or nothing: one source breaking must not make another source disappear
    // from view, but the broken one has to say so itself.
    expect(out.sources.map((s) => s.id)).toEqual(['standards', 'pk'])
    expect(out.sources[1].index).toBe('')
    expect(out.degraded).toEqual([{ source: 'pk', reason: 'index unreadable' }])
  })

  it('marks a non-empty index that parses to zero entries as degraded, distinguishably', async () => {
    const svc = new DocsService([stubSource('design', DIALECT)])
    const out = await svc.sources()
    expect(out.degraded).toEqual([{ source: 'design', reason: 'index parsed to zero entries' }])
    expect(out.sources[0].index).toBe(DIALECT) // the body is handed out as usual — the model can still read it itself
  })

  // Important 3. route() kept answering correctly while sources() returned an empty array — and
  // mcp-server.factory writes that empty array straight into the body of docs://sources, which is
  // the first surface a client reads **at startup**. There, "no source configured at all" looks
  // exactly like "there is no documentation here", precisely the worst failure mode §6.1 names.
  it('reports itself unavailable when no source is configured — never an empty list', async () => {
    const svc = new DocsService([])
    expect(await svc.sources()).toEqual({
      sources: [],
      degraded: [{ source: '*', reason: 'no docs source configured' }],
    })
  })

  // Minor 8. For the same broken source, the two tools must produce statements that **can be joined
  // together**: the same type, the same field names.
  it('describes a broken source in the same shape route() uses', async () => {
    const broken = stubSource('pk', INDEX)
    broken.repo.readFile.mockRejectedValue(new Error('boom'))
    const svc = new DocsService([broken])
    const listed = await svc.sources()
    const routed = await svc.route({ task: 'commit', repo: 'r' })
    expect(listed.degraded).toEqual(routed.degraded)
  })

  // Minor 10. The sha is what carries freshness: when it cannot be obtained it is absent plus one
  // degradation entry, not an empty string that would be read as a real answer.
  it('omits the sha it could not read and says why, rather than reporting an empty sha', async () => {
    const s = stubSource('pk', INDEX)
    s.repo.sha.mockRejectedValue(
      new Error('git -C /var/lib/workbench-demo/docs/pk rev-parse HEAD failed'),
    )
    const out = await new DocsService([s]).sources()
    expect('sha' in out.sources[0]).toBe(false)
    expect(out.degraded).toEqual([{ source: 'pk', reason: 'commit sha unavailable' }])
    expect(JSON.stringify(out)).not.toContain('/var/lib/workbench-demo/docs')
  })

  it('throws when the merged index blows the hard budget — never silently truncates (§7.6)', async () => {
    const huge = 'x'.repeat(SOURCES_BUDGET_CHARS + 1)
    const svc = new DocsService([stubSource('big', huge)])
    await expect(svc.sources()).rejects.toThrow(/budget/)
  })

  // Minor 10. What the budget measures has to be **the string of bytes that is actually delivered**:
  // the resource body serializes the whole object, whereas counting only index.length puts the
  // overhead of id/label/sha/degraded outside the budget — so a listing that is "just barely
  // compliant" can still blow up the client's context. Here the sum of the two sources' bodies lands
  // exactly on the budget, so after serialization it must exceed it.
  it('measures the payload it actually delivers, not just the index bodies', async () => {
    const half = 'x'.repeat(SOURCES_BUDGET_CHARS / 2)
    const svc = new DocsService([stubSource('a', half), stubSource('b', half)])
    await expect(svc.sources()).rejects.toThrow(/budget/)
  })
})

// A single source can break in two places within **one** fetch: an unreadable index (readFile) and
// an unobtainable sha (rev-parse) are two independent failure paths. And this is not a constructed
// corner case — it is the most **common** one: a source that has never been cloned gives both of
// them at once.
//
// Every existing degradation test lets a source break in only one place, so when the `.slice(0, 1)`
// inside `for (const reason of snap.reasons)` is changed in **both** places, in sources() and in
// route(), all of src/core/docs/ still comes out green (measured). That sources()/route()
// consistency test does not see it either — the same mutation affects both sides identically, so
// both sides remain equal.
//
// So this group does three things: it makes one source really have two reasons; it watches the two
// loops **separately** (one runs only sources(), the other only route()), so that changing either
// half on its own turns red; and the fixture is not degenerate along the dimension "number of
// reasons per source" — that is exactly the shape stepped into last round, do not step into it again
// along another dimension.
describe('a source that is degraded twice over reports both reasons, in both tools', () => {
  // A source that has never been cloned: readFile throws (index unreadable), rev-parse throws (sha
  // unobtainable).
  const neverCloned = (id: string): StubSource => {
    const s = stubSource(id, INDEX)
    s.repo.readFile.mockRejectedValue(new Error(`ENOENT: /var/lib/workbench-demo/docs/${id}/i`))
    s.repo.sha.mockRejectedValue(
      new Error(`git -C /var/lib/workbench-demo/docs/${id} rev-parse HEAD failed`),
    )
    return s
  }

  const BOTH = (id: string): { source: string; reason: string }[] => [
    { source: id, reason: 'index unreadable' },
    { source: id, reason: 'commit sha unavailable' },
  ]

  it('sources() fans out every reason, not just the first', async () => {
    const out = await new DocsService([neverCloned('pk')]).sources()
    expect(out.degraded).toEqual(BOTH('pk'))
  })

  it('route() fans out every reason, not just the first', async () => {
    const out = await new DocsService([neverCloned('pk')]).route({ task: 'commit', repo: 'r' })
    expect(out.degraded).toEqual(BOTH('pk'))
  })

  // Both dimensions non-degenerate at the same time: several sources × several reasons per source,
  // mixed with one source that breaks in a single place and one healthy source — all three ways of
  // slicing, "report only the first reason", "report only the first source" and "report only one
  // reason per source", have to turn red.
  it('keeps every reason of every source, with sources degraded to different depths', async () => {
    const shaOnly = stubSource('design', INDEX)
    shaOnly.repo.sha.mockRejectedValue(new Error('rev-parse failed'))
    const svc = new DocsService([neverCloned('pk'), shaOnly, stubSource('standards', INDEX)])
    const listed = await svc.sources()
    expect(listed.degraded).toEqual([
      ...BOTH('pk'),
      { source: 'design', reason: 'commit sha unavailable' },
    ])
    const routed = await svc.route({ task: 'commit', repo: 'r' })
    expect(routed.degraded).toEqual(listed.degraded)
    // The healthy source appears in the listing as usual, and with its sha — degradation is not all
    // or nothing.
    expect(listed.sources.map((s) => s.id)).toEqual(['pk', 'design', 'standards'])
    expect(listed.sources[2].sha).toBe('sha-standards')
  })

  // That consistency assertion above (route().degraded === sources().degraded) is not enough on its
  // own: the same mutation landing on both loops leaves both sides equal. So this one explicitly
  // requires that **each** side equals that literal pair of entries — that is, it does not take one
  // half of the system under test as the benchmark for the other half.
  it('does not measure one tool against the other — both are pinned to the literal pair', async () => {
    const svc = new DocsService([neverCloned('pk')])
    expect((await svc.sources()).degraded).toHaveLength(2)
    expect((await svc.route({ task: 'commit', repo: 'r' })).degraded).toHaveLength(2)
  })
})

describe('DocsService.route', () => {
  it('routes with the sha of each source attached, and matched:true', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    const result = await svc.route({ task: 'commit', repo: 'workbench-demo/ai-workbench' })
    expect(result.matched).toBe(true)
    expect(result.hits.map((h) => h.path)).toEqual(['git-convention.md'])
    expect(result.sha).toEqual({ standards: 'sha-standards' })
    expect(result.degraded).toBeUndefined()
  })

  it('says matched:false — NOT degraded — when the route table simply has no answer', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    const result = await svc.route({ task: 'deploy', repo: 'r' })
    expect(result.matched).toBe(false)
    expect(result.degraded).toBeUndefined()
  })

  it('says degraded — NOT matched:false — when a source cannot be read (§6.1)', async () => {
    const broken = stubSource('pk', INDEX)
    broken.repo.readFile.mockRejectedValue(new Error('boom'))
    const svc = new DocsService([stubSource('standards', INDEX), broken])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.degraded).toEqual([{ source: 'pk', reason: 'index unreadable' }])
    expect(result.matched).toBe(true) // standards still answered
  })

  it('reports a non-empty index that parsed to zero entries as degraded, not as "not covered"', async () => {
    const svc = new DocsService([stubSource('design', DIALECT)])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.matched).toBe(false)
    // Must be distinguishable from "cannot be read": an unattended harness uses these two statements
    // to decide whether to carry on changing code with "I have looked it up".
    expect(result.degraded).toEqual([{ source: 'design', reason: 'index parsed to zero entries' }])
  })

  it('separates an empty index file from one that parsed to nothing', async () => {
    const svc = new DocsService([stubSource('design', '   \n')])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.degraded).toEqual([{ source: 'design', reason: 'index empty' }])
  })

  it('reports an unparsable index separately from an unreadable one', async () => {
    const svc = new DocsService([stubSource('pk', '{}', {}, 'toc-json')])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.degraded).toEqual([{ source: 'pk', reason: 'index unparsable' }])
  })

  it('reports a git timeout as a timeout, not as an unreadable index', async () => {
    const slow = stubSource('pk', INDEX)
    slow.repo.sha.mockRejectedValue(new DocsGitTimeoutError('pk', 15_000))
    const svc = new DocsService([slow])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    // The index can be read, the sha cannot — calling that "index unreadable" points the diagnosis
    // at the wrong place.
    expect(result.degraded).toEqual([
      { source: 'pk', reason: 'commit sha unavailable: git timed out after 15000ms' },
    ])
    expect(result.hits.map((h) => h.path)).toEqual(['git-convention.md'])
    expect(result.sha).toEqual({})
  })

  it('reports itself unavailable when no source is configured at all', async () => {
    const svc = new DocsService([])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.matched).toBe(false)
    expect(result.degraded).toEqual([{ source: '*', reason: 'no docs source configured' }])
  })

  it('refuses an unknown requested source rather than reporting "no source configured"', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    // "No source configured at all" is unavailability, "the source you named does not exist" is a
    // mistake by the caller — describe the latter as the former and operators go looking at
    // DOCS_SOURCES while the problem is actually in the call parameters.
    await expect(svc.route({ task: 'commit', repo: 'r', source: 'nope' })).rejects.toThrow(
      /unknown docs source "nope"/,
    )
  })

  it('restricts to one source when asked', async () => {
    const other = stubSource('pk', INDEX)
    const svc = new DocsService([stubSource('standards', INDEX), other])
    const result = await svc.route({ task: 'commit', repo: 'r', source: 'standards' })
    expect(result.sha).toEqual({ standards: 'sha-standards' })
    expect(other.repo.readFile).not.toHaveBeenCalled()
  })
})

// The standards change far more slowly than the knowledge base, so a repeated route answers from a
// cache instead of re-reading and re-parsing every index. The cache key is the source's commit sha:
// the sha is the one fact that says whether the index could have changed, so a new commit (a pull
// that moved HEAD) invalidates the entry, and nothing else does.
describe('DocsService caches each source index by commit sha', () => {
  it('answers a repeated route without re-reading the index while the sha is unchanged', async () => {
    const src = stubSource('standards', INDEX)
    const svc = new DocsService([src])
    const first = await svc.route({ task: 'commit', repo: 'r' })
    const second = await svc.route({ task: 'commit', repo: 'r' })
    expect(second).toEqual(first)
    expect(src.repo.readFile).toHaveBeenCalledTimes(1)
  })

  it('re-reads the index once the sha moves, and serves the new content', async () => {
    const src = stubSource('standards', INDEX)
    const svc = new DocsService([src])
    await svc.route({ task: 'commit', repo: 'r' })
    // A pull brought a new commit that renamed the page.
    src.repo.sha.mockResolvedValue('sha-standards-2')
    src.repo.readFile.mockResolvedValue('- [Commit rules](commit-rules.md) - Conventional Commits')
    const after = await svc.route({ task: 'commit', repo: 'r' })
    expect(src.repo.readFile).toHaveBeenCalledTimes(2)
    expect(after.hits.map((h) => h.path)).toEqual(['commit-rules.md'])
    expect(after.sha).toEqual({ standards: 'sha-standards-2' })
  })

  it('never caches a degraded snapshot, so a transient failure heals on the next call', async () => {
    const src = stubSource('standards', INDEX)
    src.repo.readFile.mockRejectedValueOnce(new Error('boom'))
    const svc = new DocsService([src])
    const broken = await svc.route({ task: 'commit', repo: 'r' })
    expect(broken.degraded).toEqual([{ source: 'standards', reason: 'index unreadable' }])
    const healed = await svc.route({ task: 'commit', repo: 'r' })
    expect(healed.degraded).toBeUndefined()
    expect(healed.hits.map((h) => h.path)).toEqual(['git-convention.md'])
  })

  it('does not cache without a sha: an unknown commit cannot prove the index unchanged', async () => {
    const src = stubSource('standards', INDEX)
    src.repo.sha.mockRejectedValue(new Error('rev-parse failed'))
    const svc = new DocsService([src])
    await svc.route({ task: 'commit', repo: 'r' })
    await svc.route({ task: 'commit', repo: 'r' })
    expect(src.repo.readFile).toHaveBeenCalledTimes(2)
  })

  it('keeps one entry per source, so the cache cannot grow with caller input', async () => {
    const src = stubSource('standards', INDEX)
    const svc = new DocsService([src])
    for (const repo of ['a', 'b', 'c']) {
      await svc.route({ task: 'commit', repo, language: repo })
    }
    expect(src.repo.readFile).toHaveBeenCalledTimes(1)
  })
})

// Important 4. The design contract is "pointers, a few files", and before this round **no layer at
// all** bounded the number of entries: an index with 200 repo registrations spits out 200 entries /
// 21k characters in one go. The bound lives in DocsService (routeDocs stays a pure ranker), and it
// **never takes a silent slice** — the global constraint of this axis is to never degrade quietly.
describe('DocsService.route bounds how many pointers it returns', () => {
  // Every entry can be hit by task='commit', so they rank the same and are ordered by path alone —
  // truncation takes the first N of the sorted order.
  const many = (n: number): string =>
    Array.from(
      { length: n },
      (_, i) => `- [Git convention ${i}](git-convention-${String(i).padStart(3, '0')}.md) — c`,
    ).join('\n')

  it('caps the hits at the configured maximum and says so, with the total that matched', async () => {
    const svc = new DocsService([stubSource('standards', many(200))], { maxHits: 10 })
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits).toHaveLength(10)
    // A silent slice would make an unattended caller read "the first 10 entries" as "10 entries in
    // total" and then carry on changing code with the confidence of "I have checked everything" —
    // the same discipline as docs://sources throwing on a budget overrun (instead of truncating).
    expect(result.truncated).toEqual({ returned: 10, total: 200 })
    expect(result.matched).toBe(true)
  })

  it('returns the top of the ranking, not an arbitrary slice', async () => {
    const svc = new DocsService([stubSource('standards', many(200))], { maxHits: 3 })
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits.map((h) => h.path)).toEqual([
      'git-convention-000.md',
      'git-convention-001.md',
      'git-convention-002.md',
    ])
  })

  it('says nothing about truncation when nothing was truncated', async () => {
    const svc = new DocsService([stubSource('standards', many(3))], { maxHits: 10 })
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits).toHaveLength(3)
    expect(result.truncated).toBeUndefined()
  })

  it('applies a default bound when none is configured', async () => {
    const svc = new DocsService([stubSource('standards', many(200))])
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits.length).toBeLessThanOrEqual(DEFAULT_ROUTE_MAX_HITS)
    expect(result.truncated?.total).toBe(200)
  })
})

describe('DocsService.read', () => {
  it('reads a file with the source sha attached', async () => {
    const svc = new DocsService([stubSource('standards', INDEX, { 'git-convention.md': '# Git' })])
    expect(await svc.read('standards', 'git-convention.md')).toEqual({
      source: 'standards',
      path: 'git-convention.md',
      sha: 'sha-standards',
      content: '# Git',
    })
  })

  it('refuses an unknown source id rather than guessing', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    await expect(svc.read('nope', 'x.md')).rejects.toThrow(/unknown docs source/)
  })

  it('turns a missing file into a clean 404 that does not leak the server path', async () => {
    const svc = new DocsService([stubSource('standards', INDEX)])
    const err = (await svc.read('standards', 'absent.md').catch((e: unknown) => e)) as Error
    expect(err.message).toMatch(/absent\.md/)
    expect(err.message).not.toContain('/var/lib/workbench-demo/docs')
  })

  // Minor 6. `sha: await m.repo.sha()` used to sit **outside** the ENOENT rewrite above, so a single
  // git failure would carry the literal `git -C /var/lib/workbench-demo/docs/pk rev-parse HEAD` (together with
  // the layout of DOCS_WORKDIR) all the way into the model, into the audit detail and into MCP's
  // isError body — which is exactly the reason that rewrite exists.
  it('does not let a git failure turn a successful read into a leaked server path', async () => {
    const s = stubSource('standards', INDEX, { 'a.md': '# A' })
    s.repo.sha.mockRejectedValue(
      new Error('Command failed: git -C /var/lib/workbench-demo/docs/standards rev-parse HEAD'),
    )
    const out = await new DocsService([s]).read('standards', 'a.md')
    expect(out.content).toBe('# A') // once the body has been read it should be handed out: not getting the commit id must not void a successful read
    expect('sha' in out).toBe(false)
    expect(out.degraded).toEqual([{ source: 'standards', reason: 'commit sha unavailable' }])
    expect(JSON.stringify(out)).not.toContain('/var/lib/workbench-demo/docs')
  })

  it('reports a git timeout on read the same way the other two tools do', async () => {
    const s = stubSource('standards', INDEX, { 'a.md': '# A' })
    s.repo.sha.mockRejectedValue(new DocsGitTimeoutError('standards', 15_000))
    const out = await new DocsService([s]).read('standards', 'a.md')
    expect(out.degraded).toEqual([
      { source: 'standards', reason: 'commit sha unavailable: git timed out after 15000ms' },
    ])
  })
})

// The line of defense against path traversal sits in DocsRepo.readFile (lexical check + realpath
// re-check), in one single place. What this group tests is not that line of defense itself
// (docs-repo.spec.ts already tests it, including symlinks) but that **docs.read really goes through
// it** — if someone ever takes the shortcut of using fs.readFile in the service, these two turn red.
describe('DocsService.read goes through DocsRepo containment (design §11)', () => {
  let root: string
  let svc: DocsService

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'docs-svc-'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    const cfg: DocsSourceConfig = {
      id: 'standards',
      label: 'L',
      remote: 'https://git.test/x.git',
      indexPath: 'index.md',
      kind: 'markdown-index',
    }
    // root points directly at the temporary directory itself, and DocsRepo appends cfg.id below it —
    // so the working copy directory is <root>/standards, while the two assertions below only care
    // about "out of bounds is refused", regardless of whether there are any files in the directory.
    svc = new DocsService([{ id: cfg.id, cfg, repo: new DocsRepo(root, cfg) }])
  })

  it('refuses a traversal path', async () => {
    await expect(svc.read('standards', '../../etc/passwd')).rejects.toThrow(
      /resolves outside source root/,
    )
  })

  it('refuses an absolute path', async () => {
    await expect(svc.read('standards', '/etc/passwd')).rejects.toThrow(
      /resolves outside source root/,
    )
  })
})

describe('DocsService.refresh', () => {
  it('ensures the working copy exists before pulling it', async () => {
    const s = stubSource('standards', INDEX)
    const svc = new DocsService([s])
    expect(await svc.refresh()).toEqual([])
    // pull() is bound to fail on a directory that has never been cloned, so ensure has to run first
    // — the order itself is the behavior under test.
    expect(s.repo.ensure).toHaveBeenCalled()
    expect(s.repo.pull).toHaveBeenCalled()
    expect(s.repo.ensure.mock.invocationCallOrder[0]).toBeLessThan(
      s.repo.pull.mock.invocationCallOrder[0],
    )
  })

  it('reports each failure instead of swallowing it, and one failure never stops the others', async () => {
    const broken = stubSource('pk', INDEX)
    broken.repo.pull.mockRejectedValue(new Error('could not pull docs source "pk"'))
    const ok = stubSource('standards', INDEX)
    const svc = new DocsService([broken, ok])
    // Swallowing the error and leaving the caller to try/catch is dead code in this task's brief:
    // refresh never rejects, so that catch is never reached. A failure has to appear as a **return
    // value** for it to be recorded in the log at all.
    expect(await svc.refresh()).toEqual([
      { source: 'pk', reason: 'could not pull docs source "pk"' },
    ])
    expect(ok.repo.pull).toHaveBeenCalled()
  })

  it('never rejects — a refresh failure is data, not an exception', async () => {
    const broken = stubSource('pk', INDEX)
    broken.repo.ensure.mockRejectedValue(new DocsGitTimeoutError('pk', 60_000))
    const svc = new DocsService([broken])
    await expect(svc.refresh()).resolves.toHaveLength(1)
  })
})

// Sensitive change (specification/security.md): a Bitbucket credential is added to the backend.
// Custody of the credential itself is guaranteed by DocsRepo (docs-repo.spec.ts asserts the
// argv/env separation); what this group guards is that **it does not leak out on the DocsService
// side**: the return values of listing, routing and reading, plus the reason string of one failed
// refresh.
describe('DocsService credential custody', () => {
  const TOKEN = 'tok-service-secret'
  const cfg: DocsSourceConfig = {
    id: 'pk',
    label: 'paradise-knowledge',
    remote: 'https://bitbucket.example.com/scm/parut/paradise-knowledge.git',
    indexPath: 'tooling/toc.json',
    kind: 'toc-json',
  }

  it('keeps the token out of every value a caller can observe', async () => {
    // git really does echo the URL with the credential back into its errors — simulate one such
    // failure, then prove it cannot get outside.
    const run = async () => {
      throw new Error(
        `fatal: could not read from https://x-token-auth:${TOKEN}@bitbucket.example.com`,
      )
    }
    const svc = new DocsService([
      { id: cfg.id, cfg, repo: new DocsRepo(tmpdir(), cfg, TOKEN, run as never) },
    ])

    const failures = await svc.refresh()
    expect(failures).toHaveLength(1)
    expect(JSON.stringify(failures)).not.toContain(TOKEN)

    const sources = await svc.sources()
    expect(JSON.stringify(sources)).not.toContain(TOKEN)

    const route = await svc.route({ task: 'commit', repo: 'r' })
    expect(JSON.stringify(route)).not.toContain(TOKEN)

    const err = await svc.read('pk', 'anything.md').catch((e: Error) => e)
    expect(String(err)).not.toContain(TOKEN)
  })
})
