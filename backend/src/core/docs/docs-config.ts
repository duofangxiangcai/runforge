import { isAbsolute } from 'node:path'
import {
  DOCS_SOURCE_ID_RE,
  GIT_USERNAME_RE,
  INDEX_KINDS,
  type DocsSourceConfig,
  type IndexKind,
} from './docs.types'

// A literal check on a relative path that "has to stay inside the repo". **Does not touch the
// file system** — this is config parse time, and the working copy does not exist yet (a source
// has not been cloned yet the first time it is configured), so all that can be judged is the
// literal text. The real check (judged a second time, after realpath) sits in resolveInside in
// docs-repo.ts; both are needed: this one gets "misconfigured" called out at **startup time**,
// that one blocks "the model handed over a bad path" at **read time**.
//
// Both separators are split on: on Windows the `\` in `a\..\..\etc` is a separator, and this
// config is JSON written by a human, so either one showing up in it is no surprise. Splitting on
// one more does no collateral damage — a backslash has no business in a path inside a repo.
function relPathProblem(p: string): string | undefined {
  if (isAbsolute(p) || p.startsWith('/') || p.startsWith('\\')) {
    return 'must be a path inside the source repo, not an absolute path'
  }
  const segments = p.split(/[\\/]+/)
  if (segments.includes('..')) {
    return 'must not contain a ".." segment'
  }
  // `.git` is not documentation. An index pointing into it can only be a misconfiguration, and
  // underneath it are the commit history, author email addresses, internal remote hostnames, and
  // every secret that was ever committed, deleted later, but whose object is still there.
  if (segments.some((s) => s.toLowerCase() === '.git')) {
    return 'must not reach into the ".git" directory'
  }
  return undefined
}

// Multiple sources as configuration (design §3.2): adding a fourth index source is
// **configuration, not code**. This is exactly the shape of mcpdoc (several labelled sources
// sharing one set of tools). Not configured returns an empty list — so docs.* reports itself as
// unavailable instead of pretending "the spec does not mention it".
export function parseDocsSources(get: (key: string) => string | undefined): DocsSourceConfig[] {
  const raw = get('DOCS_SOURCES')
  if (!raw || raw.trim() === '') {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`DOCS_SOURCES is not valid JSON: ${(e as Error).message}`)
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError('DOCS_SOURCES must be a JSON array of source objects')
  }
  const seen = new Set<string>()
  return parsed.map((entry, i) => {
    const e = entry as Partial<DocsSourceConfig>
    const where = `DOCS_SOURCES[${i}]`
    // Report **all** missing fields, not just the first one: a half-configured source has to say
    // in one go what is still missing, otherwise operators have to try the fields out one by one
    // through repeated restarts — and every round is another spell of "is this axis usable at
    // all?" left hanging.
    const missing = (['id', 'label', 'remote', 'indexPath'] as const).filter(
      (field) => typeof e[field] !== 'string' || e[field] === '',
    )
    if (missing.length > 0) {
      throw new Error(
        `${where}: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} required`,
      )
    }
    if (!(INDEX_KINDS as readonly string[]).includes(e.kind as string)) {
      throw new Error(`${where}: kind must be one of ${INDEX_KINDS.join(' | ')}`)
    }
    // The id is the **only** field that acts both as a path segment and as an environment variable
    // name, and up to now it was not validated at all. Both consequences were observed in
    // practice (see the note on DOCS_SOURCE_ID_RE): `../..` drops the working copy outside the
    // root, and two ids that differ only in punctuation share one credential. This one check
    // closes both — and it has to run **before** the duplicate check, because duplicate works on
    // the raw id and cannot stop the "same name after normalization" class.
    if (!DOCS_SOURCE_ID_RE.test(e.id as string)) {
      throw new Error(
        `${where}: id "${e.id as string}" must match ${String(DOCS_SOURCE_ID_RE)} — ` +
          `the id is used both as a directory name under DOCS_WORKDIR and as part of the ` +
          `DOCS_CREDENTIAL_<ID> variable name, so anything else can escape the workdir or ` +
          `collide with another source's credential`,
      )
    }
    // indexPath used to be checked only for "is it a non-empty string", so `/etc/passwd` was
    // perfectly legal at config time and surfaced only at run time, as a vague `index unreadable`
    // — and that sentence points operators at the network.
    const indexProblem = relPathProblem(e.indexPath as string)
    if (indexProblem !== undefined) {
      throw new Error(`${where}: indexPath "${e.indexPath as string}" ${indexProblem}`)
    }
    if (seen.has(e.id as string)) {
      throw new Error(`${where}: duplicate source id "${e.id as string}"`)
    }
    seen.add(e.id as string)
    // username is optional. If given, it must have the allow-listed shape: it ends up being
    // consumed by the credential helper, and the config is written by a human. An empty string is
    // rejected too — "configured but empty" is almost always a slip, and it makes git authenticate
    // with an empty username and then get a 401, whose body is deliberately discarded, so
    // troubleshooting has no clue to go on.
    if (e.username !== undefined) {
      if (typeof e.username !== 'string' || !GIT_USERNAME_RE.test(e.username)) {
        throw new Error(`${where}: username must match ${String(GIT_USERNAME_RE)}`)
      }
    }
    return {
      id: e.id as string,
      label: e.label as string,
      remote: e.remote as string,
      indexPath: e.indexPath as string,
      kind: e.kind as IndexKind,
      ...(e.username === undefined ? {} : { username: e.username }),
    }
  })
}
