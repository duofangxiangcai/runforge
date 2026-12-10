// Domain model of the index-based knowledge sources (design §3). A **pure** module: it does not
// import Nest / fs / child_process.
//
// Why these two sources do not go into RAG (design §3.1): the corpus is too small, and humans/tools
// have already produced a stronger routing signal than embeddings would (pk's toc.json carries a
// description per entry, 50/100 carries a repositories mapping). On top of that, every fetch of the
// index routing can answer "why this file" — vector recall cannot. This is exactly the trade-off
// mcpdoc states.

// The task dimension of `docs.route` (Q1 ruling: a closed enum). Closed = the same input always
// routes to the same set of files, which is replayable, unit-testable and can be guarded by a
// golden set. Adding an entry means updating both the routing table and this union type.
export const DOC_TASKS = [
  'edit-code',
  'commit',
  'branch',
  'test',
  'security',
  'deploy',
  'observability',
  'docs',
] as const
export type DocTask = (typeof DOC_TASKS)[number]

export const INDEX_KINDS = ['toc-json', 'markdown-index'] as const
export type IndexKind = (typeof INDEX_KINDS)[number]

// The "username" slot in HTTP basic authentication. GitLab and Bitbucket follow different
// conventions (this axis is connected to both at once: docs.example.com and bitbucket.example.com),
// and getting it wrong only yields a 401 — and in order not to leak the credential, ensure()/pull()
// throw away the entire body of that 401, so what the operators get is a failure without a reason.
// Hence it is made configurable per source.
//
// The default is `x-token-auth`: that is what Bitbucket uses for access tokens, while GitLab's PAT
// accepts any non-empty username (the token goes in the password slot). Elsewhere in the same
// repository the harness uses `oauth2` for GitLab; both work, but when a real 401 shows up this is
// the first place to change.
//
// ⚠️ **Not verified against a real server.** As of today exactly one thing has been verified offline
// about this value: `git credential fill` does hand it back verbatim (the two real-git tests in
// docs-repo.spec.ts). **No** real authentication against docs.example.com or bitbucket.example.com has
// ever run through it — this axis has not had a credential provisioned yet, and the tests in this
// repository never go on the network. So the first 401 is very likely to originate from this line:
// in order not to leak the credential, ensure()/pull() throw away the entire body of the 401, and
// the operators will only see `could not clone docs source "<id>"`. **When you see that sentence,
// come and change this first** (or configure a per-source `username`), do not start by investigating
// the network.
export const DEFAULT_GIT_USERNAME = 'x-token-auth'

// The allow-list shape of a source id. The id is **two things** at once, so validation has to
// satisfy two properties at the same time:
//
//   1) **A segment of a filesystem path** — DocsRepo puts the working copy under
//      `<DOCS_WORKDIR>/<id>`. Measured: the id `../../../../etc/evil` turns the repo directory into
//      `/etc/evil`, `git clone` will create it, and `docs.read` then serves files from underneath
//      it.
//   2) **Part of a credential environment variable name** — `DOCS_CREDENTIAL_<ID>` (see
//      credentialEnvKey in docs.module.ts). That transformation collapses every non-alphanumeric
//      character into an underscore and then upper-cases, so it is **not injective** by itself:
//      measured, `ai-first`, `ai_first` and `ai.first` are accepted as three different sources while
//      all three resolve to DOCS_CREDENTIAL_AI_FIRST. Adding a source that differs only in
//      punctuation therefore quietly hands the first source's Bitbucket token to it — and DocsRepo
//      will send that token to **this** source's remote, that is, to a host it does not belong to.
//
// This character set shuts down both. As a path: no `/`, no `\`, no `.`, and it cannot be empty, so
// it can only be an ordinary directory name. As an environment variable name: on this character set
// the transformation is **injective character by character** — `a-z` → `A-Z` is injective, digits
// stay put, `-` → `_` while `_` itself is not in the character set (so no second character maps to
// `_`), and upper-case letters are not in the character set either (otherwise `a` and `A` would
// collide). Unchanged length + injective character by character ⇒ the whole string is injective.
// docs.module.spec.ts nails this down by exhaustion, because "let's change the character set" is the
// change most likely to happen here and also the one most likely to quietly bring (a) back.
export const DOCS_SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]*$/

// The username is handed to the credential helper. The value itself only travels via env (it never
// enters argv), but it is still allow-list validated: the configuration is written by a human, and
// once this string is stuffed into a shell fragment there is an injection surface. Better to reject
// it loudly at parse time.
export const GIT_USERNAME_RE = /^[A-Za-z0-9._@-]+$/

export interface DocsSourceConfig {
  id: string // Stable identifier; goes into the arguments and the return values of route/read
  label: string // One sentence for the model to read
  remote: string // git remote (used by clone/pull)
  indexPath: string // Relative path of the index file inside the repo — **read the source repository's index, do not maintain a copy** (design §11 index drift)
  kind: IndexKind
  username?: string // The username slot of HTTP basic; defaults to DEFAULT_GIT_USERNAME
}

// The reason why a source cannot answer right now. `source` uses `'*'` to mean "the whole axis" (no
// source configured at all).
// Kept strictly apart from `matched:false`: the former means **cannot be read**, the latter means
// **not written** (design §6.1, which this design marks as the most severe failure mode — an
// unattended harness will keep changing code with the confidence of "I looked it up").
export interface DocsDegradation {
  source: string
  reason: string
}

export interface DocsSourceState {
  id: string
  label: string
  // The current commit sha of this source (design §9: the carrier of freshness). **Absent when it
  // cannot be obtained**, rather than an empty string: the sha is the carrier of freshness, `''`
  // would be read as a real answer ("this source has no commit"), whereas an absent field cannot be.
  // The fact that it could not be obtained shows up on its own as a DocsDegradation in
  // DocsSourcesResult.degraded.
  sha?: string
  index: string // The index body
}

// The return value of `docs.sources`. **Not** a bare array: an empty array is written verbatim into
// the body by MCP's docs://sources resource, and "no source configured at all" then looks exactly
// like "there is no documentation here" — the worst failure mode called out in design §6.1, and it
// lands precisely on the surface a client reads at startup. So, just like RouteResult, it carries
// degraded, and it is **the same field of the same type**: for one and the same broken source the
// two tools have to give statements that can be joined together, rather than one giving a string and
// the other an array.
export interface DocsSourcesResult {
  sources: DocsSourceState[]
  degraded?: DocsDegradation[]
}

export interface RouteHit {
  source: string
  path: string
  why: string // Why this file — the auditability of index routing lives in this one line
}

// The explicit signal for hits being truncated by the cap. **Never a silent slice**: the global
// constraint of this design is that this axis never degrades quietly (`docs://sources` going over
// budget throws instead of truncating), and a pointer list silently cut down to 10 entries is
// completely indistinguishable, for an unattended caller, from "there are only these 10 in total".
// So a truncation has to report its own numbers: how many were given, how many matched in total.
export interface RouteTruncation {
  returned: number // The number of hits actually returned (= the current cap)
  total: number // The total number matched before sorting
}

export interface RouteResult {
  hits: RouteHit[]
  matched: boolean // false = there is no corresponding entry in the routing table (≠ cannot be read)
  sha: Record<string, string> // sourceId -> commit sha
  degraded?: DocsDegradation[] // Some source cannot be read — semantically different from matched:false
  truncated?: RouteTruncation // Hits truncated by the cap — different from both degraded and matched: the answer is correct, just incomplete
}

export interface ReadResult {
  source: string
  path: string
  // Same reasoning as DocsSourceState.sha: it is possible to read the body but not the sha
  // (rev-parse can fail on its own), and an empty string would be read as a real answer. Only an
  // absent field plus a degraded entry states it clearly.
  sha?: string
  content: string
  degraded?: DocsDegradation[]
}
