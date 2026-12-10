// The **pure** argument surface of `git clone`. Pulled out as pure functions because every credential
// guarantee on this path is one flag or one environment variable -- a missing one is a silent leak, and that
// class of regression is only caught by asserting on argv/env.

export const TOKEN_ENV_VAR = 'REQUIREMENT_GIT_TOKEN'

// The GIT_ASKPASS script. git calls it with a prompt string ("Username for 'https://...': " / "Password for
// ..."), and we answer oauth2 / the token accordingly. **The token travels only through the environment**, so
// it never reaches argv (invisible to `ps`) and never reaches .git/config (no credentials in the URL).
export const ASKPASS_SCRIPT = [
  '#!/bin/sh',
  'case "$1" in',
  '  Username*) echo "oauth2" ;;',
  `  *) echo "$${TOKEN_ENV_VAR}" ;;`,
  'esac',
  '',
].join('\n')

export function cloneArgs(url: string, branch: string, dest: string): string[] {
  return [
    // Disable any credential helper configured on the host: this clone may use exactly the one credential we
    // hand it, and must never quietly pick up somebody else's.
    '-c',
    'credential.helper=',
    'clone',
    '--depth',
    '1',
    '--single-branch',
    '--branch',
    branch,
    // Option terminator: without it, git reads a url starting with `-` as an option.
    '--',
    url,
    dest,
  ]
}

export function cloneEnv(
  base: NodeJS.ProcessEnv,
  token: string,
  askpassPath: string,
): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_ASKPASS: askpassPath,
    // Without this, a wrong credential leaves git hanging on an interactive prompt nobody will ever answer,
    // and the request wedges.
    GIT_TERMINAL_PROMPT: '0',
    [TOKEN_ENV_VAR]: token,
  }
}

// Whitespace, control characters, backslash. WHATWG swallows leading and trailing whitespace and deletes
// tab/CR/LF from **anywhere** in the string; the lexical stripper reads it literally. The moment the two
// disagree about "what this string even is", it is the same class of hole again: a scheme the parser sees and
// the stripper does not -- `  https://oauth2:tok@g/x` slipped past the stripper and through the gate in
// exactly that way.
//
// The backslash is the second source of the same thing, and a nastier one: WHATWG treats `\` as an authority
// terminator (equivalent to `/`), curl and git do **not**. A single backslash is enough --
//
//   https:///a\oauth2:glpat-x@g/x.git
//     lexical stripper: the scheme matches `https://`, the authority up to the first `/` is
//                       empty, the `@` lands in the tail -> returned unchanged, not one
//                       character of the token lost;
//     new URL         : host='a', userinfo empty -> hasCredentials says "no credentials", the
//                       gate lets it through;
//     git/curl        : userinfo=`a\oauth2:glpat-x`, host=`g` -- measured: it sent
//                       `Authorization: Basic` to `g`, which base64-decodes to
//                       `a\oauth2:glpat-x`.
//
// Three parties read out three different strings, and the one that carries the token onto the network is
// precisely the one with no say. `\` is the only authority terminator WHATWG has that the lexical stripper
// does **not**, and a legitimate clone url contains no backslash -- so reject the whole class, as with
// whitespace, rather than chase a fourth normalisation rule.
// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHAR = /[\u0000-\u0020\u007f\\]/

// Is this url the kind of string every party reads as the same string? The shared precondition of both
// stripping and validation.
export function isCleanUrlText(url: string): boolean {
  return url.length > 0 && !UNSAFE_URL_CHAR.test(url)
}

// **The auditor that runs after stripping.** Uses the parser the other way round: instead of making the
// lexical stripper predict WHATWG's normalisation rules, ask the parser afterwards whether any credentials
// are left.
//
// Why it has to work this way: WHATWG treats any number of slashes after a special scheme alike -- `https:/`,
// `https:///` and `https:/\` all normalise to the same url -- while the stripper\'s scheme regex only
// recognises `://`. So `https:/oauth2:glpat-x@g/x.git` comes back from stripping unchanged and carries the
// token into argv, into .git/config, into RepoRef.url. Teaching the regex to "count slashes" would just be
// another guess at the normalisation rules, and that guess has now lost three rounds in a row (opaque scheme,
// whitespace, slash count). What changes here is **the bet itself**: the two parsers need not agree on "what
// this string is", only on "the result holds no userinfo" -- a far smaller and far more stable assertion.
//
// Anything that does not parse answers false ("no credentials"): such a url is rejected outright by
// isCloneableUrl, so this function never gets to rule on it.
export function hasCredentials(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.username !== '' || parsed.password !== ''
  } catch {
    return false
  }
}

// May this url be handed to git? **Not** "is it an http url" -- the name has to say all three things, or
// someone will one day ask about an unstripped url and get the misleading answer "that is not an http url":
//  1. the text itself is unambiguous (whitespace / control characters / backslash, see
//     isCleanUrlText);
//  2. the transport is on the allowlist -- `git clone -- file:///...` does succeed, and every session's
//  2. workspace under the same root belongs to **the same uid**, which 0700 does not stop: one session can
//  2. clone another session's private source into its own workspace, and the CLI then reads and summarises
//  2. it. The endpoint carries the same gate (Task 10) -- a second one lives here because this service is a
//  2. reusable unit, and a boundary this serious must not rest on the caller alone;
//  3. no credential at all survives the stripping (see hasCredentials). This one **assumes it is given a
//  3. stripped url**: it asks "are any credentials left", not "were there credentials to begin with".
export function isCloneableUrl(url: string): boolean {
  // Refuse anything carrying whitespace / control characters / backslash, so this pure function cannot
  // disagree with the stripper even when the caller forgot to check first.
  if (!isCleanUrlText(url)) return false
  if (hasCredentials(url)) return false
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== ''
  } catch {
    return false
  }
}

// The url handed to git -- **not the text the user typed, but a url rebuilt from the parse result**.
//
// Every gate before this one does the same job: keep the parsers from disagreeing. This one is different --
// it blocks the **consequence** of a disagreement: should another one be found tomorrow, the part the lexical
// stripper misread still cannot reach git, because what git gets is a string rebuilt from WHATWG's protocol +
// host + port + pathname + hash. The worst residue therefore drops from "credentials sent as userinfo to a
// host of the attacker's choosing" to "a secret sitting quietly in the path" -- the latter produces no
// Authorization header and never leaves the machine, a known and accepted Minor. This matters more than (1)
// and (2): it does not depend on us guessing the normalisation rules right next time.
//
// userinfo, query string and fragment are **all left out of the rebuild**: userinfo is the reason this module
// exists; a query string has no legitimate use on a clone url (see withoutQuery); neither has a fragment --
// and it is an exit all the same, `https://g/team/api.git#oauth2:glpat-x@evil.com` reaches argv unchanged
// (visible to `ps`) and RepoRef.url, and from there the database, the response body and CONTEXT.md. curl cuts
// the fragment off before it goes on the wire, so there is no Authorization header and nothing leaves the
// machine -- but "not into argv / not into a persistent record / not into the response body" is a rule this
// path set for itself, and a fragment with no legitimate use is not worth breaking it for.
//
// Everything the rebuild changes about a legitimate url (each one measured, see the task-7 report): the
// default port is dropped (:443 on https, :80 on http -- the same port), scheme and host are lowercased (DNS
// and schemes are both case-insensitive, and git in fact errors out on `HTTPS://`), and an IDN host becomes
// punycode (curl does UTS-46 itself anyway). Percent-encoding already present in the path is kept verbatim;
// port and IPv6 literals stay byte for byte. The one non-equivalence is a path segment that is exactly `%2e`
// / `%2e%2e`: WHATWG resolves it away as a dot segment, git sends it as written -- such a segment cannot
// occur in a real repository path, and resolving errs on the safer side.
//
// Returns null when there is nothing to rebuild (not a cloneable http(s) url) -- the caller must reject, and
// must never fall back to the original text.
export function rebuildCloneUrl(url: string): string | null {
  if (!isCloneableUrl(url)) return null
  const parsed = new URL(url)
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  return parsed.href
}

// url -> the url with every credential taken off. **Purely literal, no URL parsing** -- it was the parser
// that made the previous version miss `oauth2:glpat-x@g/workbench-demo/api.git`: `new URL` reads `oauth2:` as an opaque
// scheme, leaving username and password empty, so it passed through untouched into argv, .git/config and
// RepoRef.url (and from RepoRef into the database, the response and CONTEXT.md). Credential stripping must
// never depend on "is this a valid URL".
//
// Strip rather than reject: the author's intent (clone this repository) is clear, and we collect the
// credential separately anyway. What is genuinely illegitimate is rejected by isCloneableUrl -- but **strip
// first, reject second**, or the url on the rejection path is the very one most likely to still carry a
// credential.
export function withoutCredentials(url: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? ''
  const rest = url.slice(scheme.length)
  // The authority runs to the first / ? #. An `@` inside the path (`/@scope/pkg`) is not a credential and
  // must stay.
  const end = rest.search(/[/?#]/)
  const authority = end === -1 ? rest : rest.slice(0, end)
  const tail = end === -1 ? '' : rest.slice(end)
  // The **last** `@`: the credential in `u:p@ss@host` is `u:p@ss`, and stopping at the first `@` leaves
  // debris like `ss@host`.
  const at = authority.lastIndexOf('@')
  return scheme + (at === -1 ? authority : authority.slice(at + 1)) + withoutQuery(tail)
}

// Drop the query string **whole**, without judging which parameter looks like a credential. The previous
// version named names (private_token / access_token ...), which is a denylist, and a denylist only ever gets
// found out one hole at a time: `job_token` (GitLab's own CI token parameter), `private%5Ftoken` (the
// comparison is against the undecoded name) and `?x=1;private_token=...` (split on `&` only) all walked
// underneath it and on into argv, RepoRef.url, the database and CONTEXT.md. A clone url's query string has no
// legitimate use, so the whole thing goes -- this ends the class of problem instead of patching a fourth
// hole.
function withoutQuery(tail: string): string {
  const q = tail.indexOf('?')
  if (q === -1) return tail
  const hash = tail.indexOf('#', q)
  return tail.slice(0, q) + (hash === -1 ? '' : tail.slice(hash))
}

// A token shorter than this is not replaced literally. See redactToken.
const MIN_LITERAL_REDACTION = 8

// git's error messages spit the URL back out verbatim. Any free text coming from git must pass through here
// before it is stored or returned to the frontend.
export function redactToken(text: string, token: string): string {
  const urlScrubbed = text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
  // A too-short token only gets the url scrubbed, with no literal replacement. With token = `t`, the line
  // below would turn **every single letter t** in the error into `***`:
  //   fa***al: could no*** read Username for 'h******ps://gi***.example.com'
  // That text becomes RepoRef.error -> the response -> CONTEXT.md, and renderContextMd hands it to the model
  // as **fact**. An author who mistyped a token (the most common thing to happen during recovery) needs one
  // look at the error, and instead gets garbage in which "authentication failed" and "branch does not exist"
  // are indistinguishable -- the failure direction requires uniformly that the author be told, not fobbed
  // off.
  // The real leak surface is the credential in the url, which the line above already scrubbed; nor is
  // anything shorter than 8 characters a real token.
  if (token.length < MIN_LITERAL_REDACTION) return urlScrubbed
  return urlScrubbed.split(token).join('***')
}
