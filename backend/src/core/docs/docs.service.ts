import { DocsGitTimeoutError } from './docs-repo'
import { routeDocs, type RoutableSource } from './docs-route'
import { parseIndex, type IndexEntry } from './toc-index'
import type { DocsRepo } from './docs-repo'
import type {
  DocsDegradation,
  DocsSourceConfig,
  DocsSourcesResult,
  DocsSourceState,
  DocTask,
  ReadResult,
  RouteResult,
} from './docs.types'
import { errorMessage } from '../util/error-message'

// The hard budget for docs://sources. Empirical value from pk: once a hook's additionalContext
// exceeds 10,000 characters, Claude Code offloads the full text into a file and leaves only a
// ~2 KB preview in the context, **silently dropping the rest** (design §7.5 / §7.6).
// So going over the limit **throws** here instead of truncating — the failure mode of silent
// truncation is "the model believes it has seen the complete listing".
//
// What is measured is **the exact byte string that gets delivered** (the entire return value
// after JSON.stringify), not the sum of the index body lengths: the resource body serializes the
// whole object, and counting only index.length would push the overhead of id/label/sha/degraded
// outside the budget, so a listing that is "just barely compliant" could still blow up the
// client's context — a budget that does not hold for the delivered artifact is not a budget.
export const SOURCES_BUDGET_CHARS = 10_000

// The default hit ceiling for one docs.route (can be overridden via DOCS_ROUTE_MAX_HITS, see
// docs.module.ts). The design contract is "pointers, a handful of files": 8 task axes × a small
// number of sources, so a normal route returns a single-digit number of entries.
export const DEFAULT_ROUTE_MAX_HITS = 10

// The degradation reason is a **contract**, not log wording: an unattended caller relies on it to
// tell "cannot be read" from "cannot be parsed" from "was never written".
// Concretely in this repository: parseMarkdownIndex silently drops lines whose separator is not a
// hyphen, lines with more than one link, and lines wrapped in `**[bold]**` (toc-index.spec.ts
// pins down all three forms, and this repository's own hub document happens to use exactly that
// dialect). So "the file is clearly non-empty, yet parses to 0 entries" is a day that really does
// happen, and it must have a name of its own — calling it unreadable would point the operators at
// the network, and saying nothing at all would be read as "the spec does not cover it".
const REASON = {
  unreadable: 'index unreadable',
  unparsable: 'index unparsable',
  empty: 'index empty',
  zeroEntries: 'index parsed to zero entries',
  noSource: 'no docs source configured',
} as const

export interface MountedDocsSource {
  id: string
  cfg: DocsSourceConfig
  // Depends only on the four methods actually used: DocsService does not clone, does not resolve
  // paths, does not touch credentials — those three things belong entirely to DocsRepo, including
  // the path traversal protection for `docs.read` (lexical check + realpath re-check, design §11).
  repo: Pick<DocsRepo, 'ensure' | 'pull' | 'sha' | 'readFile'>
}

// The state of one source within a single fetch. index/entries and sha are two independent
// failure paths (the former reads a file, the latter runs git rev-parse), so the degradation
// reasons are collected separately and then merged.
interface SourceSnapshot {
  raw: string
  entries: IndexEntry[]
  sha?: string
  reasons: string[]
}

// A source's parsed index as of one commit. Keyed by the commit sha, because the sha is the one
// fact that says whether the index could have changed: the backend owns the working copy and only
// `refresh()` moves it, so while HEAD stays put the file under it does too.
interface CachedIndex {
  sha: string
  raw: string
  entries: IndexEntry[]
}

export class DocsService {
  private readonly maxHits: number
  // One entry per mounted source, replaced when that source's sha moves. The standards change far
  // more slowly than the knowledge base, so a repeated route answers from here instead of
  // re-reading and re-parsing every index; and unlike the kb.search result cache (dropped on every
  // ingest of any source) an entry here outlives everything except a new commit of its own source.
  // Bounded by the number of sources, not by caller input: `task`/`repo`/`language` only feed the
  // pure ranker, never the key, so the unauthenticated MCP edge cannot grow this map.
  private readonly indexCache = new Map<string, CachedIndex>()

  // The ceiling lives in **this layer**, not inside routeDocs: routeDocs is a pure sorter, what it
  // hands out is "a total order arranged by relevance"; "how many entries one answer carries" is a
  // fetch policy, tied to configuration and unrelated to the sorting rules. Mixing it into the
  // sorter would make that golden sorting test depend on two things at once.
  constructor(
    private readonly mounted: MountedDocsSource[],
    opts: { maxHits?: number } = {},
  ) {
    this.maxHits = opts.maxHits ?? DEFAULT_ROUTE_MAX_HITS
  }

  // Periodic refresh (Q3: server-side clone + periodic pull). ensure has to run first — a pull on
  // a directory that has never been cloned is bound to fail, and every refresh round would then
  // just be repeating the same error.
  //
  // **Failure as a return value**, not as an exception: one source that cannot be pulled must not
  // drag down the rest, but it must never be swallowed either. Swallowing it and then letting the
  // caller try/catch is dead code — that catch is never reached.
  async refresh(): Promise<DocsDegradation[]> {
    const results = await Promise.all(
      this.mounted.map(async (m): Promise<DocsDegradation | null> => {
        try {
          await m.repo.ensure()
          await m.repo.pull()
          return null
        } catch (e) {
          // DocsRepo guarantees that neither of the two shapes it throws contains a credential: a
          // clone/pull failure is collapsed into a single sentence carrying only the source id,
          // and the timeout sentence carries only the source id and the budget. This property is
          // held down by the credential custody group in docs.service.spec.ts.
          return { source: m.id, reason: errorMessage(e) }
        }
      }),
    )
    return results.filter((r): r is DocsDegradation => r !== null)
  }

  async sources(): Promise<DocsSourcesResult> {
    // "not a single source is configured" has to be said out loud, rather than returning an empty
    // array. This return value is written verbatim into the body of MCP's docs://sources resource,
    // and that is the first surface a client reads **at startup**: an empty array reads there as
    // "there are no documents here", exactly the worst failure mode named in §6.1. route() has
    // answered this way all along, and the two tools must not be inconsistent.
    if (this.mounted.length === 0) {
      return { sources: [], degraded: [{ source: '*', reason: REASON.noSource }] }
    }
    const out: DocsSourceState[] = []
    const degraded: DocsDegradation[] = []
    for (const m of this.mounted) {
      const snap = await this.snapshot(m)
      for (const reason of snap.reasons) {
        degraded.push({ source: m.id, reason })
      }
      out.push({
        id: m.id,
        label: m.cfg.label,
        // If the sha cannot be obtained it is absent (a degraded entry was already recorded
        // above). An empty string would be read as a real answer.
        ...(snap.sha === undefined ? {} : { sha: snap.sha }),
        index: snap.raw,
      })
    }
    const result: DocsSourcesResult = {
      sources: out,
      ...(degraded.length > 0 ? { degraded } : {}),
    }
    const total = JSON.stringify(result).length
    if (total > SOURCES_BUDGET_CHARS) {
      throw new Error(
        `docs://sources is ${total} chars, over the ${SOURCES_BUDGET_CHARS} budget — ` +
          `add a second-level index rather than letting the tail be dropped silently`,
      )
    }
    return result
  }

  async route(input: {
    task: DocTask
    repo: string
    language?: string
    source?: string
  }): Promise<RouteResult> {
    if (this.mounted.length === 0) {
      // "not a single source is configured" means this axis is **unavailable**, not "the routing
      // table has no such entry" (§6.1).
      return {
        hits: [],
        matched: false,
        sha: {},
        degraded: [{ source: '*', reason: REASON.noSource }],
      }
    }
    // Naming a source that does not exist means the caller got the argument wrong — reporting it
    // as "no docs source configured" would send the operators digging through DOCS_SOURCES, while
    // the problem is actually in the input argument. Same rejection sentence as read().
    const wanted = input.source ? [this.require(input.source)] : this.mounted

    const routable: RoutableSource[] = []
    const sha: Record<string, string> = {}
    const degraded: DocsDegradation[] = []

    for (const m of wanted) {
      const snap = await this.snapshot(m)
      for (const reason of snap.reasons) {
        degraded.push({ source: m.id, reason })
      }
      if (snap.sha !== undefined) {
        sha[m.id] = snap.sha
      }
      routable.push({ id: m.id, entries: snap.entries })
    }

    const ranked = routeDocs(routable, {
      task: input.task,
      repo: input.repo,
      language: input.language,
    })
    // Truncation **always comes with a statement about it**. Quietly slicing is a blanket ban on
    // this axis: a pointer list silently cut down to maxHits entries is, for an unattended caller,
    // completely indistinguishable from "that is all there is", and it will then go on changing
    // code with the confidence of "I looked everything up". How many were given and how many there
    // are in total are both written into the return value, so the caller can decide for itself to
    // narrow the query.
    const hits = ranked.slice(0, this.maxHits)
    return {
      hits,
      matched: hits.length > 0,
      sha,
      ...(degraded.length > 0 ? { degraded } : {}),
      ...(ranked.length > hits.length
        ? { truncated: { returned: hits.length, total: ranked.length } }
        : {}),
    }
  }

  async read(source: string, path: string): Promise<ReadResult> {
    const m = this.require(source)
    // The path traversal protection lives in DocsRepo.readFile → resolveInside (lexical check +
    // realpath re-check); this place **neither reimplements nor bypasses it**: one single source
    // of truth, and bypassing it would amount to opening a second, unprotected door.
    const content = await m.repo.readFile(path).catch((e: unknown) => {
      // "the file does not exist" is an ordinary 404, but the original fs sentence carries the
      // server-side absolute path (so the layout of DOCS_WORKDIR would travel to the model along
      // with the tool's return value). Replaced by a sentence that names only the source id and
      // the repository-relative path.
      // All other errors are rethrown as they are — especially the out-of-bounds rejection: that
      // sentence is our own and has to reach the caller verbatim.
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`docs.read: "${path}" does not exist in docs source "${source}"`)
      }
      throw e
    })
    // The sha and the body are **two independent failure paths** (one reads a file, one runs
    // `git rev-parse`), so this also goes through degradation rather than throwing: turning an
    // entire successful read into a failure just because the commit number cannot be obtained is
    // going too far. More importantly, it must never throw bare: the original sentence
    // `git -C /var/lib/workbench-demo/docs/pk rev-parse HEAD` would carry the layout of DOCS_WORKDIR all the
    // way into the model, into the audit detail and into MCP's isError body — which is exactly the
    // reason the ENOENT rewrite above exists, and read() used to be the only tool without a sha
    // degradation path.
    const { sha, reason } = await this.shaOf(m)
    return {
      source,
      path,
      ...(sha === undefined ? {} : { sha }),
      content,
      ...(reason === undefined ? {} : { degraded: [{ source, reason }] }),
    }
  }

  private require(source: string): MountedDocsSource {
    const m = this.mounted.find((s) => s.id === source)
    if (!m) {
      throw new Error(`unknown docs source "${source}"`)
    }
    return m
  }

  // The complete state of one source within a single fetch. sources() and route() share it, so
  // "what counts as degraded" is written only once — two tools giving inconsistent accounts of the
  // same broken source is worse than either account on its own.
  //
  // The sha is resolved first because it is the cache key. A hit skips the index read entirely; a
  // snapshot is only stored when it is complete (sha known, no degradation), so one transient read
  // failure is never pinned until the next commit.
  private async snapshot(m: MountedDocsSource): Promise<SourceSnapshot> {
    const { sha, reason: shaReason } = await this.shaOf(m)
    const cached = this.indexCache.get(m.id)
    if (sha !== undefined && cached?.sha === sha) {
      return { raw: cached.raw, entries: cached.entries, sha, reasons: [] }
    }

    const reasons: string[] = []
    let raw = ''
    let entries: IndexEntry[] = []
    try {
      raw = await m.repo.readFile(m.cfg.indexPath)
      if (raw.trim() === '') {
        reasons.push(REASON.empty)
      } else {
        try {
          entries = parseIndex(m.cfg.kind, raw)
          if (entries.length === 0) {
            reasons.push(REASON.zeroEntries)
          }
        } catch {
          reasons.push(REASON.unparsable)
        }
      }
    } catch {
      // The reason is not carried outward: the underlying error may contain a server-side path,
      // while all the caller needs is "the index of this source cannot be read".
      reasons.push(REASON.unreadable)
    }

    // Index reasons first, then the sha reason: the order both tools have always reported.
    if (shaReason !== undefined) {
      reasons.push(shaReason)
    }
    if (sha !== undefined && reasons.length === 0) {
      this.indexCache.set(m.id, { sha, raw, entries })
    }

    return { raw, entries, sha, reasons }
  }

  // The commit sha of that source, or a sentence saying why it cannot be obtained. The three tools
  // sources()/route()/read() share it — "the sha cannot be obtained" must be the same thing and
  // the same sentence in all three places, and read() previously had no such path at all.
  private async shaOf(m: MountedDocsSource): Promise<{ sha?: string; reason?: string }> {
    try {
      return { sha: await m.repo.sha() }
    } catch (e) {
      // A timeout and "cannot be pulled" are different diagnoses, and DocsGitTimeoutError
      // **passes through** ensure()/pull() instead of being collapsed into that generic failure
      // sentence — code that matches against the old message string will miss it.
      // All other errors say nothing but 'commit sha unavailable': the underlying original
      // sentence carries the server-side absolute path.
      return {
        reason:
          e instanceof DocsGitTimeoutError
            ? `commit sha unavailable: ${e.message.replace(/ for docs source ".*"$/, '')}`
            : 'commit sha unavailable',
      }
    }
  }
}
