import { Logger } from '@nestjs/common'
import { resolveGitLabBaseUrl } from '../gitlab/gitlab-base-url'
import { GitLabHttpClient, GitLabHttpError } from '../gitlab/gitlab-http-client'
import {
  declarationOf,
  parsePathDeclaration,
  parseProjectDeclarations,
  pathAllowed,
  type PathDeclaration,
} from './gitlab-path-filter'
import type { ContractLang } from './kb-read'
import {
  sameTitle,
  type KbSource,
  type SourceChange,
  type SourceDocument,
  type TrilingualTitle,
} from './kb-shape'
import { resolveSourceLang, parseConfiguredLang } from './language'
import {
  parseProjectEntries,
  parseProjectSettings,
  type GitLabProjectSettings,
} from './gitlab-kb-config-parsers'
import { iterate, sameListing, type Pull, type SourceReader } from './source-reader'
import { parseWholeNonNegativeEnv } from '../util/env-number'
import { firstH1 } from './chunking'

export type { GitLabProjectSettings }

// The **real** GitLab source client behind the SourceReader seam (DESIGN-0014-C §mock|real;
// specs 2026-06-10-kb-gitlab-real-source + 2026-06-10-kb-permissions-incremental-refresh §5).
// One reader ingests one OR MORE projects that share a base URL / token (KB_GITLAB_PROJECTS); each
// project may name its own branch and language (`GitLabKbConfig.projectSettings`) and its own path
// declaration (`GitLabKbConfig.projectDeclarations`).
// Pull shape: probe each project's branch head SHA → `unchanged` when every head matches the committed
// fingerprint; otherwise a single `full` stream re-lists every project (bounded prefetch window,
// O(window) memory). Re-listing all projects on any change keeps the one reader's full listing
// authoritative, so the ingestor's source-scoped tombstone derivation stays correct — no project can
// tombstone another's documents, and dropping a project from config cleanly removes its docs. The
// fingerprint advances only via commit(), which the ingestor calls after the whole pull applied — a
// failed round is rescanned next time. The token stays server-side and is used read-only.
//
// What it ingests is two decisions, not one: the `.md` extension (below) and the ingested/excluded
// paths a document tree declares about itself (`gitlab-path-filter.ts`, WP-39.6 D10). Before D10 only
// the first existed, so a declaration like `docs/README.md` section 12 was a statement of intent.
//
// What LANGUAGE it ingests a document as is a third decision, and it is made per document rather
// than once per reader (`language.ts`, developer ruling 4 of 2026-09-17 on finding 39). A deployment
// may still pin the whole source with KB_GITLAB_LANG, which then wins over the profile.

export interface GitLabKbConfig {
  baseUrl: string // e.g. https://docs.example.com (no trailing slash)
  projects: string[] // one or more paths-with-namespace, e.g. ['workbench-demo/ai-first-development', 'workbench-demo/handbook']
  token: string // read-only project/group access token with access to every project
  branch: string
  concurrency: number // KB_REFRESH_CONCURRENCY: prefetch window for full pulls (spec §7.2)
  // The ingested/excluded paths of `UC-KNOW-21` (WP-39.6 D10). REQUIRED rather than optional, even
  // though two empty lists mean the same thing as an absent field: the empty declaration is a
  // deliberate "ingest everything" (see `PathDeclaration`), so the compiler naming every place that
  // builds a config is the only thing that makes that choice visible at the construction site. An
  // optional field would let a reader be wired with no declaration by accident and by intent alike,
  // and the two would be indistinguishable. `parseGitLabKbConfig` always fills it.
  //
  // **One declaration per reader, while the reader ingests SEVERAL projects, and that is a risk the
  // wiring cannot remove.** Sharing base URL, token and branch says nothing about sharing a directory
  // layout, so a table filled from one project's `docs/README.md` section 12 also decides what every
  // OTHER project may ingest. Each of their documents the table does not name is dropped from the
  // listing here and afterwards tombstoned by the ingestor's derived sweep, and the full-pull wipe
  // guard does not catch that: it refuses only a listing that renews NO live document of a source,
  // and this listing still renews the one project the table fits, so the sweep looks like an ordinary
  // refresh. Two document trees that need different paths therefore need two declarations: since
  // 2026-10-08 a project can carry its own (`projectDeclarations` below), and this field is then
  // only the declaration of the projects that name none.
  //
  // The constructor warns by name whenever this is non-empty for more than one project rather than
  // refusing: a shared declaration across repositories that really do share a tree shape is a
  // legitimate deployment, and failing its boot would be worse than the risk.
  declaration: PathDeclaration
  // The boundary of single projects (WP-41.20, O-62), keyed by project. A project listed here is
  // governed by its own entry; every other project keeps `declaration`. Optional, and absent means
  // "no project has its own", which is the behaviour before this field existed. It closes the risk
  // named above for the projects that declare themselves: their layout no longer has to match the
  // shared table.
  projectDeclarations?: Record<string, PathDeclaration>
  // KB_GITLAB_LANG: the language EVERY document of this reader is written in, when the deployment
  // knows it. Absent is the ordinary case and means "ask the page" (`resolveSourceLang`), which is
  // what the ruling asks for: which language a source is written in follows the rules of that
  // source, and most repositories here have no such rule, they have a mixture.
  //
  // OPTIONAL, unlike `declaration` above, and for the reason that makes that one required: an absent
  // declaration and an empty one are two spellings of the same behaviour, so the field has to be
  // stated to be seen, while an absent language and a configured one behave DIFFERENTLY. There is
  // nothing to make visible at the construction site: leaving it out is the detector, and that is
  // the right default for every source this repository ships.
  lang?: ContractLang
  // What one project does differently from the shared values above, keyed by its path (design
  // 2026-10-08-kb-pk-from-gitlab). A field a project's entry leaves out falls back to the shared
  // one, so an absent map, an absent entry and an empty entry all mean exactly what the reader did
  // before per-project settings existed. Optional for that reason: unlike `declaration`, absence is
  // not a second spelling of a choice, it is the absence of one.
  projectSettings?: Readonly<Record<string, GitLabProjectSettings>>
}

// Env → config, or null when the real reader isn't configured (the module then binds the mock).
// KB_GITLAB_PROJECTS (comma-separated) is preferred; the singular KB_GITLAB_PROJECT is still honored
// for single-repo deployments. All projects share KB_GITLAB_BASE_URL and TOKEN. The branch, the path
// declaration and the language are shared too unless a project names its own: a branch after `@` in
// the project list (`group/project@master`), a declaration as `project=path` entries in
// KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS (`parseProjectDeclarations`), and a language in
// KB_GITLAB_PROJECT_SETTINGS (see `parseProjectSettings`).
export function parseGitLabKbConfig(
  get: (key: string) => string | undefined,
): GitLabKbConfig | null {
  const baseUrl = resolveGitLabBaseUrl(
    { GITLAB_BASE_URL: get('GITLAB_BASE_URL'), KB_GITLAB_BASE_URL: get('KB_GITLAB_BASE_URL') },
    'KB_GITLAB_BASE_URL',
  )
  const projectsRaw = get('KB_GITLAB_PROJECTS') ?? get('KB_GITLAB_PROJECT')
  const token = get('KB_GITLAB_TOKEN')
  if (!baseUrl || !projectsRaw || !token) {
    return null
  }
  const entries = projectsRaw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (!entries.length) {
    return null
  }
  const { projects, settings } = parseProjectEntries(entries)
  for (const [project, own] of Object.entries(
    parseProjectSettings(get('KB_GITLAB_PROJECT_SETTINGS'), projects),
  )) {
    settings[project] = { ...settings[project], ...own }
  }
  return {
    baseUrl,
    projects,
    token,
    branch: get('KB_GITLAB_BRANCH') || 'main',
    concurrency: parseRefreshConcurrency(get('KB_REFRESH_CONCURRENCY')),
    declaration: parsePathDeclaration(get),
    projectDeclarations: parseProjectDeclarations(get, projects),
    lang: parseConfiguredLang(get('KB_GITLAB_LANG'), 'KB_GITLAB_LANG'),
    ...(Object.keys(settings).length > 0 ? { projectSettings: settings } : {}),
  }
}

// Refresh cadence in minutes (KB_REFRESH_INTERVAL_MINUTES). 0 disables the timer; unset/garbage
// falls back to 60 — idle scans are 1 API call per project thanks to the fingerprint short-circuit.
export function parseRefreshMinutes(raw: string | undefined): number {
  return parseWholeNonNegativeEnv(raw, 60)
}

// KB_REFRESH_CONCURRENCY, floored at THIS call site rather than inside `parseWholeNonNegativeEnv` itself.
// `parseRefreshMinutes` above legitimately accepts 0 through the same helper (it disables the
// timer), so widening the helper's own floor would silently change that call too — a concurrency of
// 0 is not a comparable "off switch". `streamFull`'s prefetch guard is
// `window.length < this.config.concurrency`, so a concurrency of 0 never starts a fetch: the
// generator yields no documents while `pull()` still reports `mode: 'full'`, and the ingestor reads
// that valid-looking empty full pull as license to tombstone every live document of the source. A
// misconfigured env var would otherwise silently delete the corpus.
//
// This DIFFERS ON PURPOSE from the sibling Confluence reader's inline concurrency parsing
// (`confluence-source-reader.ts:43`, `Number.isFinite(raw) && raw > 0 ? raw : 3`), and the
// difference is the mechanism, not the threshold: that reader never PRODUCES a zero either, but it
// gets there by silently substituting its own default — a value the operator never chose, for a
// typo they will never see. That is the fail-open shape the wider scan calls out ("fail-open
// defaults convert outages and misconfiguration into plausible-looking results"): a config that
// silently halves a deployment's refresh throughput is a support ticket nobody can diagnose. This
// reader refuses instead, matching its own convention for a config value that is plainly wrong (see
// the KB_GITLAB_LANG throw above), because the reason 0 is refused is sharper here: it once yielded
// an empty full pull that the ingestor's tombstone sweep read as "every document of this source is
// gone", so a value the operator did not choose must not be invented for them — the deployment
// should fail to boot instead.
function parseRefreshConcurrency(raw: string | undefined): number {
  const n = parseWholeNonNegativeEnv(raw, 3)
  if (n === 0) {
    throw new Error(
      'KB_REFRESH_CONCURRENCY must be a positive concurrency: 0 makes every full pull yield no documents',
    )
  }
  return n
}

interface TreeEntry {
  path: string
  type: 'blob' | 'tree'
}

// What a document gets when neither the deployment nor the page itself says anything (see the call
// site in `document`).
const UNPROFILABLE_LANG: ContractLang = 'en'

export class GitLabSourceReader implements SourceReader {
  // Per-project branch head SHA the index last successfully applied (advanced only by commit()).
  // null until the first committed pull; a project absent from the map has never been ingested.
  private committed: Map<string, string> | null = null
  private readonly logger = new Logger(GitLabSourceReader.name)
  private readonly gl: GitLabHttpClient

  constructor(
    private readonly config: GitLabKbConfig,
    fetchFn: typeof fetch = fetch,
  ) {
    this.gl = new GitLabHttpClient({
      baseUrl: config.baseUrl,
      token: config.token,
      fetchFn: (url, init) => fetchFn(url, init),
      maxPages: KB_LISTING_MAX_PAGES,
    })
    // The hole D10 opened and cannot close: ONE declaration, SEVERAL projects (see
    // `GitLabKbConfig.declaration`). The first correct use of the declaration is also the trap, so
    // the reader says out loud, once at construction, which repositories a single table now governs
    // and what happens to their unnamed documents. Warn rather than refuse: repositories that share
    // a tree shape are a legitimate deployment, and refusing at parse time would break their boot
    // over a risk that is only a risk. Nothing downstream reports this on its own, which is why the
    // one line has to carry the whole consequence chain instead of pointing at a symptom.
    // Only the projects the shared table actually governs count: one with its own declaration is
    // not exposed to it.
    const shared = this.config.projects.filter(
      (p) => this.config.projectDeclarations?.[p] === undefined,
    )
    const declared =
      this.config.declaration.ingested.length + this.config.declaration.excluded.length
    if (declared > 0 && shared.length > 1) {
      this.logger.warn(
        `One knowledge-base path declaration now governs all ${shared.length} GitLab ` +
          `projects of this reader: [${shared.join(', ')}]. ` +
          `KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS are read once per reader, not once per ` +
          `repository, so a table written for one project's docs/README.md section 12 also decides ` +
          `what the others may ingest. Every document of those repositories that the table does not ` +
          `name is dropped from the listing and then tombstoned by the ingestor's derived sweep, and ` +
          `the full-pull wipe guard does not catch it: it refuses only a listing that renews NO live ` +
          `document of a source, and this listing still renews the project the table fits. Verify ` +
          `that every one of these repositories has the directory layout the declaration describes, ` +
          `or scope their boundary with project=path entries in the same variables.`,
      )
    }
  }

  // The values one project is read with: its own where it has them, the shared ones otherwise.
  private settingsOf(project: string): {
    branch: string
    declaration: PathDeclaration
    lang: ContractLang | undefined
  } {
    const own = this.config.projectSettings?.[project]
    return {
      branch: own?.branch ?? this.config.branch,
      declaration: declarationOf(project, this.config.declaration, this.config.projectDeclarations),
      lang: own?.lang ?? this.config.lang,
    }
  }

  sources(): KbSource[] {
    return ['gitlab']
  }

  // Same projects, branches, paths and languages: the head SHAs committed so far still describe
  // what the index holds. A rotated token alone does not change that.
  adoptState(previous: SourceReader): void {
    if (
      previous instanceof GitLabSourceReader &&
      sameListing(previous.config, this.config, 'token')
    ) {
      this.committed = previous.committed
    }
  }

  // Each project fails on its own (review fix W15 of design 2026-10-08-kb-pk-from-gitlab). A project
  // this reader cannot read (a token without membership, a renamed branch, a mirror that is gone)
  // used to throw out of the whole pull, and the ingestor then dropped every other project with it:
  // with paradise-knowledge configured by default, one missing membership would have emptied
  // ai-workbench's refresh too. Now such a project is logged by name and skipped for this pull, and
  // the pull `retains` its documents, so the ingestor neither sweeps them nor counts them in its wipe
  // guard. Only when EVERY project fails does the pull fail as a whole, which is what a reader of a
  // single project always did and still does.
  async pull(): Promise<Pull> {
    const heads = new Map<string, string>()
    // Projects this pull could not read, filled by the head probe here and by the listing below.
    const failed = new Map<string, Error>()
    for (const project of this.config.projects) {
      try {
        heads.set(project, await this.headSha(project))
      } catch (err) {
        this.skip(project, err, failed)
      }
    }
    if (heads.size === 0) {
      throw this.everyProjectFailed(failed)
    }
    // A project that failed its probe is absent from `heads`, and from the committed map too if it
    // has failed since the last commit, so "nothing readable moved" short-circuits as before while
    // it stays unreadable. Nothing could be listed for it anyway, and its documents stay as they are.
    if (this.committed && sameHeads(this.committed, heads)) {
      return { mode: 'unchanged', changes: iterate([]), commit: () => {} }
    }
    const commit = (): void => {
      // Only what was actually listed. A project that failed mid-listing is left out, so the next
      // pull finds its head missing and lists again rather than trusting a half-applied listing.
      this.committed = new Map([...heads].filter(([project]) => !failed.has(project)))
    }
    // Any change in any project → re-list every project in full (see the file header for why this
    // keeps tombstone derivation correct across projects).
    return {
      mode: 'full',
      changes: this.streamAll(failed),
      commit,
      retains: (id) => {
        const owner = this.ownerOf(id)
        return owner !== undefined && failed.has(owner)
      },
    }
  }

  private async *streamAll(failed: Map<string, Error>): AsyncIterable<SourceChange> {
    for (const project of this.config.projects) {
      if (failed.has(project)) {
        continue
      }
      try {
        yield* this.streamFull(project)
      } catch (err) {
        // The documents of this project already yielded are applied, the rest are retained.
        this.skip(project, err, failed)
      }
    }
    if (failed.size === this.config.projects.length) {
      throw this.everyProjectFailed(failed)
    }
  }

  private skip(project: string, err: unknown, failed: Map<string, Error>): void {
    const error = err instanceof Error ? err : new Error(String(err))
    failed.set(project, error)
    this.logger.warn(
      `GitLab KB source: project "${project}" could not be read and is skipped this pull; the ` +
        `documents it already has stay as they are and the next refresh tries it again: ` +
        `${error.message}`,
    )
  }

  private everyProjectFailed(failed: Map<string, Error>): Error {
    return new Error(
      `GitLab KB source: no project could be read: ` +
        [...failed.values()].map((err) => err.message).join('; '),
    )
  }

  // The project a document id belongs to. The longest matching path wins, so a failure of `workbench-demo/kb`
  // is never read as a failure of `workbench-demo/kb/sub`, whose ids start with the same prefix.
  private ownerOf(id: string): string | undefined {
    return this.config.projects
      .filter((project) => id.startsWith(idFor(project, '')))
      .sort((a, b) => b.length - a.length)[0]
  }

  private async *streamFull(project: string): AsyncIterable<SourceChange> {
    const { declaration } = this.settingsOf(project)
    const paths = (await this.tree(project))
      .filter((e) => e.type === 'blob' && e.path.endsWith('.md'))
      // Two filters, two different questions. The extension answers "is this prose at all" (never
      // code, never a binary), and it is a property of the file. The declaration answers "is this
      // prose a SOURCE for the knowledge base, or a page that must never become one" (`UC-KNOW-21`,
      // know-knowledge-and-context-architecture.md:609-610), and it is a decision the document tree
      // made about itself. A file can pass one and fail the other in both directions, so neither
      // subsumes the other.
      //
      // Filtered here, on the listing, rather than after the fetch: an excluded page then costs no
      // API call, and no excluded text is ever held by this process at all.
      .filter((e) => pathAllowed(e.path, declaration))
      .map((e) => e.path)
    // Sliding prefetch window: at most `concurrency` document fetches in flight, O(window) memory.
    const window: Promise<SourceDocument>[] = []
    let next = 0
    const fill = (): void => {
      while (window.length < this.config.concurrency && next < paths.length) {
        const doc = this.document(project, paths[next++])
        // If an earlier awaited prefetch rejects, this generator exits with later prefetches still in
        // flight; a no-op catch keeps such an abandoned rejection from surfacing as a process-killing
        // unhandledRejection. The awaited copy in `window` still rejects, so errors still propagate.
        doc.catch(() => undefined)
        window.push(doc)
      }
    }
    fill()
    while (window.length) {
      const doc = await window.shift()!
      fill()
      yield doc
    }
  }

  private async headSha(project: string): Promise<string> {
    const commits = await this.call(project, () =>
      this.gl.get<{ id?: string }[]>(`${projectPath(project)}/repository/commits`, {
        ref_name: this.settingsOf(project).branch,
        per_page: 1,
      }),
    )
    return commits[0]?.id ?? ''
  }

  // The full recursive tree of a project, following GitLab's x-next-page pagination.
  private async tree(project: string): Promise<TreeEntry[]> {
    const { items, truncated } = await this.call(project, () =>
      this.gl.paginateResult<TreeEntry>(`${projectPath(project)}/repository/tree`, {
        recursive: true,
        ref: this.settingsOf(project).branch,
      }),
    )
    // A `full` pull derives tombstones from what it lists, so a listing cut short by the page cap
    // must fail the pull: continuing would tombstone every document past the cut.
    if (truncated) {
      throw new Error(
        `GitLab KB source: the tree of ${project} exceeds the ${KB_LISTING_MAX_PAGES}-page listing cap; ` +
          'the pull failed and nothing was tombstoned',
      )
    }
    return items
  }

  private async document(project: string, path: string): Promise<SourceDocument> {
    const encoded = encodeURIComponent(path)
    const { branch, lang } = this.settingsOf(project)
    const [markdown, lastModified] = await Promise.all([
      this.call(project, () =>
        this.gl.getText(`${projectPath(project)}/repository/files/${encoded}/raw`, { ref: branch }),
      ),
      this.lastCommitDate(project, encoded),
    ])
    return {
      id: idFor(project, path),
      source: 'gitlab',
      url: `${this.config.baseUrl}/${project}/-/blob/${branch}/${path}`,
      title: titleOf(markdown, path),
      // Per document, off the page's own text (developer ruling 4 of 2026-09-17 on finding 39). The
      // hardcoded 'en' this replaces was false for 252 of the 273 pages this deployment has
      // ingested, which is the whole of what `sourceLang` was ever asked about them.
      //
      // UNPROFILABLE_LANG is the last resort and it is the old hardcode on purpose: a page the
      // profile cannot read is a page nothing is known about, and giving it the value it carried
      // before detection existed keeps this change from inventing an answer where it has none. It
      // is reached by pages that are mostly links or code, and KB_GITLAB_LANG overrides it along
      // with everything else.
      sourceLang: resolveSourceLang(markdown, lang, UNPROFILABLE_LANG),
      markdown,
      sourceLastModified: lastModified,
      // The project (its short name) is the top browse folder, then its directories; filename = leaf.
      path: [repoLabel(project), ...path.split('/').slice(0, -1)],
    }
  }

  private async lastCommitDate(project: string, encodedPath: string): Promise<string> {
    // `encodedPath` is already percent-encoded and goes in the query verbatim.
    const commits = await this.call(project, () =>
      this.gl.get<{ committed_date?: string }[]>(
        `${projectPath(project)}/repository/commits?path=${encodedPath}`,
        { ref_name: this.settingsOf(project).branch, per_page: 1 },
      ),
    )
    // A blob without a reachable commit shouldn't happen; the pull time is an honest fallback.
    return commits[0]?.committed_date ?? new Date().toISOString()
  }

  // A refused call names the project, and keeps GitLab's own sentence: "404 Project Not Found" (no
  // membership, or gone) and "404 Branch Not Found" are different fixes behind the same status.
  private async call<T>(project: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (err) {
      if (err instanceof GitLabHttpError) {
        const said = err.detail.replace(/\s+/g, ' ').trim().slice(0, 200)
        throw new Error(
          `GitLab KB source: project "${project}": ${err.status}` +
            `${said === '' ? '' : ` (${said})`} for ${err.path.split('?')[0]}`,
        )
      }
      throw err
    }
  }
}

// Listing pages (100 entries each) followed per tree walk: 20000 entries, far above any real source.
const KB_LISTING_MAX_PAGES = 200

function projectPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}`
}

function sameHeads(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) {
    return false
  }
  for (const [project, sha] of b) {
    if (a.get(project) !== sha) {
      return false
    }
  }
  return true
}

// Project-qualified id so the same file path in two projects never collides (e.g. each repo's
// README.md). The full project path keeps it unique; the browse folder uses the short name.
function idFor(project: string, path: string): string {
  return `gitlab:${project}/${path.replace(/\.md$/, '')}`
}

// The repo's short name (last path segment) — the label of its top browse folder.
function repoLabel(project: string): string {
  return project.split('/').pop() || project
}

// Title from the first `# ` heading, falling back to the filename. The same string serves all three
// title languages, and only the body in the document's `sourceLang` is `authoritative` (kb-read's
// contract), so nothing is mislabelled as a translation.
//
// This comment used to justify that with "the corpus is English-authored", which measurement
// disproved: 252 of the 273 pages this deployment has ingested profile as German (finding 39, and
// the developer's ruling 4 of 2026-09-17 that ended the hardcoded language). The reason survives the
// correction unchanged, because it never depended on WHICH language the page is in: a heading is
// written in the page's own language, and copying it into all three slots states a title, never a
// translation.
function titleOf(markdown: string, path: string): TrilingualTitle {
  const heading = firstH1(markdown)
  const fallback = path.split('/').pop()?.replace(/\.md$/, '') ?? path
  const title = heading || fallback
  return sameTitle(title)
}
