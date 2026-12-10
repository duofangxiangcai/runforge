import { load } from 'js-yaml'

// Page front matter as a first-class read (WP-39.6, D8). A wiki page carries three facts about itself
// that neither its prose nor the store can supply, and this module is the one place that reads them:
//
//   copy-state: mirrored | migrated   the two admissible states of a copied page, and the page says
//                                     which one holds; a page declaring neither is the silent fork
//                                     the rule exists to prevent
//                                     (know-knowledge-and-context-architecture.md:144-147)
//   origin: <url or source id>        what the import recorded the page came from (:882)
//   code-paths: ['repo:glob', ...]    which code paths the page describes, each glob repo-relative
//                                     and qualified by its repository (:646-648), or the single
//                                     word `none`, which is the page declaring that it describes
//                                     no code at all
//
// It lives here rather than under `write/` because both paths read it: the mechanical checks of the
// draft chain judge a page the draft produced, and the ingest path carries the same facts into
// `KbDocument`. One parser, so a page cannot mean one thing to the gate and another to the store.
//
// YAML front matter as the syntax, and one block for all three keys, is plan decision 5
// (`docs/plans/wp-39.6-write-gate.md`): D8 then parses one thing rather than three.
//
// This module READS and never judges. Whether a page owes a code-path record at all depends on its
// layer and on whether it is mirrored, and that decision belongs to the checks in `write/checks/`.

export type CopyState = 'mirrored' | 'migrated'

// A code path is repository plus glob rather than one string, because the qualification is the point:
// `src/**` matches in every repository, so an unqualified glob makes the record look complete while
// saying nothing. Splitting it here means no consumer has to re-parse the string and get it wrong.
export interface CodePath {
  repo: string
  glob: string
}

// Every field is optional, because a page not declaring one is the normal case a check reports on,
// not an error the parser refuses. A field is present here only when it was READABLE: an unreadable
// one is absent plus `malformed`, never a half-value a consumer could act on.
export interface PageFacts {
  copyState?: CopyState
  origin?: string
  codePaths?: CodePath[]
  // The third state of the code-path record: the page DECLARES that it describes no code path. A
  // glossary, a decision list and an on-call rotation genuinely record none, and until this field
  // existed "there is nothing to record here" and "the record is missing" reached every reader as
  // one fact, so such a page could never produce a clean draft at all.
  //
  // A field of its own rather than a member of `codePaths`, because every consumer of that field
  // takes a list of paths and iterates it (`repositoriesOf`, `globsFor`, the drift job): a sentinel
  // inside the list would have to be filtered out by each of them, and the one that forgot would
  // read `none` as a repository. A reader that only knows `codePaths` keeps the answer it had.
  describesNoCode?: boolean
}

export interface ParsedPage {
  facts: PageFacts
  // The page without its front matter. A caller chunks this, so the block must not survive into it:
  // an indexed record would answer queries as prose.
  body: string
  // At least one part of the record is present and not readable. This is what lets a check say "the
  // record is not readable" rather than "the record is absent", which are different findings and send
  // a page's author to different fixes. It is emphatically not an error flag: `facts` still carries
  // everything that could be read.
  malformed: boolean
}

const BOM = '\uFEFF'

// Exactly three dashes and nothing else on the line. Not trimmed on purpose: `--- ` is a thematic
// break in a Markdown body, and a reader that accepted it would silently swallow prose as a record.
const FENCE = '---'

// Typed as the union so a typo in this list is a compile error rather than a state no page can ever
// declare. The two are the whole of it: the corpus admits exactly these (:144).
const COPY_STATES: readonly CopyState[] = ['mirrored', 'migrated']

// The word a page writes on the `code-paths` key to say that it describes no code. One key rather
// than a second one (`code-paths: none` against `describes-no-code: true`), so a reader of a page
// finds the answer where the question is asked, and so a page cannot declare both halves at once.
const NO_CODE_PATHS = 'none'

function isCopyState(value: unknown): value is CopyState {
  return typeof value === 'string' && (COPY_STATES as readonly string[]).includes(value)
}

interface Block {
  // The YAML text between the two fences.
  text: string
  // Index in the original document where the body begins, so the body can be sliced out rather than
  // rebuilt: rebuilding would normalise CRLF and change the content a chunker hashes.
  bodyStart: number
}

// One line at a time by index, because the document can be hundreds of kilobytes and only its first
// few lines are ever the record. A trailing '\r' is dropped so a CRLF document has the same fences as
// an LF one, and the returned offsets still point into the untouched original.
function nextLine(text: string, start: number): { text: string; next: number } {
  const breakAt = text.indexOf('\n', start)
  const end = breakAt === -1 ? text.length : breakAt
  const raw = text.slice(start, end)
  return {
    text: raw.endsWith('\r') ? raw.slice(0, -1) : raw,
    next: breakAt === -1 ? text.length : breakAt + 1,
  }
}

// A block is front matter only when the document OPENS with the fence and closes it again. Both halves
// matter: an unclosed fence is an ordinary thematic break at the top of a page, and treating the rest
// of the document as a record would delete the page from the body it is supposed to hand on.
function locateBlock(markdown: string): Block | null {
  const opening = nextLine(markdown, markdown.startsWith(BOM) ? BOM.length : 0)
  if (opening.text !== FENCE) {
    return null
  }
  const blockStart = opening.next
  let cursor = blockStart
  while (cursor < markdown.length) {
    const line = nextLine(markdown, cursor)
    if (line.text === FENCE) {
      // The FIRST closing fence, so a thematic break further down the page stays in the body.
      return { text: markdown.slice(blockStart, cursor), bodyStart: line.next }
    }
    cursor = line.next
  }
  return null
}

// One blank line after the closing fence is conventional layout rather than content, so it goes. Only
// one: a second is the author's own spacing, and the body is otherwise handed on byte for byte.
function stripOneBlankLine(body: string): string {
  if (body.startsWith('\r\n')) {
    return body.slice(2)
  }
  return body.startsWith('\n') ? body.slice(1) : body
}

function loadMapping(text: string, report: () => void): Record<string, unknown> | null {
  if (!text.trim()) {
    // A blank block declares nothing, which is an ABSENT record and not an unreadable one: the two
    // send the page's author to different fixes, so no fault is reported. Decided on the raw text
    // rather than on js-yaml's answer because that answer does not separate the cases: a blank block
    // loads as `undefined` on one line and as `null` on several, and `null` is also what a block
    // holding nothing but comments yields. A commented-out record IS reported below, which is the
    // right way round: to the person who has to fix it, it looks exactly like a broken one.
    return null
  }
  let value: unknown
  try {
    // `load` with no options uses js-yaml 4's DEFAULT_SCHEMA, which is already the safe one: the
    // JS-specific types (function, regexp, undefined) moved to the separate `js-yaml-js-types` package
    // and are not registered, so `!!js/function` is an unknown tag that throws instead of constructing
    // anything. There is no `safeLoad` to prefer in this version; this call IS the safe one.
    value = load(text)
  } catch {
    // The exception's message is deliberately dropped rather than carried into the finding: js-yaml 4
    // splices the failing source text into it (see `harness/workspace/k8s-connection.ts:184-193`), and
    // the failing source here is somebody's page.
    report()
    return null
  }
  // Everything that is not a mapping: a scalar, a list, and the `null` of a comments-only block or an
  // explicit `~`. The block had content, so whatever it says, it does not say the three facts.
  if (value === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) {
    report()
    return null
  }
  return value as Record<string, unknown>
}

// Absence is `undefined` and nothing else: YAML cannot produce `undefined` for a key that is written
// down, so a declared key with no value arrives as `null` and is reported. A page that misspells its
// own state must not read as a page that never declared one.
function readCopyState(raw: unknown, report: () => void): CopyState | undefined {
  if (raw === undefined) {
    return undefined
  }
  if (isCopyState(raw)) {
    return raw
  }
  report()
  return undefined
}

function readOrigin(raw: unknown, report: () => void): string | undefined {
  if (raw === undefined) {
    return undefined
  }
  // Trimmed, because surrounding whitespace in a quoted URL is a typo and not part of the origin. An
  // origin that is only whitespace is therefore empty, and empty is not an origin.
  const origin = typeof raw === 'string' ? raw.trim() : ''
  if (!origin) {
    report()
    return undefined
  }
  return origin
}

// Split at the FIRST colon: a repository name cannot contain one, a glob can (`src/**/a:b.ts`), so the
// first colon is the only unambiguous separator. Both halves are trimmed, and an empty half means the
// entry does not qualify its glob, which is the failure the qualification exists to prevent.
function readCodePath(entry: string): CodePath | undefined {
  const at = entry.indexOf(':')
  if (at === -1) {
    return undefined
  }
  const repo = entry.slice(0, at).trim()
  const glob = entry.slice(at + 1).trim()
  return repo && glob ? { repo, glob } : undefined
}

function readCodePaths(
  raw: unknown,
  report: () => void,
): CodePath[] | typeof NO_CODE_PATHS | undefined {
  if (raw === undefined) {
    return undefined
  }
  // The third state, read before the scalar below is taken for a one-entry list. `none` carries no
  // colon, so it could never be a `repo:glob` entry and nothing that used to parse changes meaning:
  // until now the word read as one broken entry, which reported the record unreadable.
  if (typeof raw === 'string' && raw.trim().toLowerCase() === NO_CODE_PATHS) {
    return NO_CODE_PATHS
  }
  // A single string counts as a one-entry list. A page describing one code path is the common case and
  // YAML invites the bare scalar for it; `agent-register.ts:44-49` normalises its own `cli` field the
  // same way, for the same reason: one shape reaches every reader, whichever way it was written.
  const entries = typeof raw === 'string' ? [raw] : raw
  if (!Array.isArray(entries)) {
    report()
    return undefined
  }
  const paths: CodePath[] = []
  for (const entry of entries) {
    const path = typeof entry === 'string' ? readCodePath(entry) : undefined
    if (path) {
      paths.push(path)
    } else {
      // One broken entry drops itself and reports the record, and the readable entries survive: a
      // check that says "and one entry is not readable" is worth more than one that loses the record.
      report()
    }
  }
  // A list that yielded nothing is no record. An empty list in the page reports no fault, since it
  // declares nothing readable but nothing broken either, and the check that asks for a record fails it
  // on `codePaths` being absent in both cases.
  return paths.length ? paths : undefined
}

// Pure: a string in, facts and the body out, no I/O and no store. The checks and the ingestor both
// call it on content they already hold.
export function parseFrontMatter(markdown: string): ParsedPage {
  const block = locateBlock(markdown)
  if (!block) {
    return { facts: {}, body: markdown, malformed: false }
  }

  const body = stripOneBlankLine(markdown.slice(block.bodyStart))
  const facts: PageFacts = {}
  let malformed = false
  const report = (): void => {
    malformed = true
  }

  const mapping = loadMapping(block.text, report)
  if (!mapping) {
    // The block still goes, whether it was readable or not. It is not prose in either case, and a page
    // whose record is broken must not get it indexed as text.
    return { facts, body, malformed }
  }

  // Read by name and assign only what was readable, so an unknown key stays out of the facts. The
  // block may legitimately carry other keys (a title, a layer hint), and `__proto__` arrives from
  // js-yaml as an own property that is never copied here.
  const copyState = readCopyState(mapping['copy-state'], report)
  if (copyState) {
    facts.copyState = copyState
  }
  const origin = readOrigin(mapping['origin'], report)
  if (origin) {
    facts.origin = origin
  }
  const codePaths = readCodePaths(mapping['code-paths'], report)
  if (codePaths === NO_CODE_PATHS) {
    facts.describesNoCode = true
  } else if (codePaths) {
    facts.codePaths = codePaths
  }

  return { facts, body, malformed }
}

// One scalar, quoted the way YAML needs. Always quoted, never plain, because the values are URLs and
// globs out of somebody else's store and a plain scalar reads several of them as something other than
// a string: `#` opens a comment, `&` an anchor, `*` an alias, `: ` a nested mapping, and no plain
// scalar carries a line break at all. Deciding per value which of those applies would be a second
// YAML implementation living next to js-yaml.
//
// `JSON.stringify` is the whole escaper on purpose: a YAML double-quoted scalar accepts JSON's escape
// set (`\"`, `\\`, `\n`, `\uXXXX`), so the JSON form of a string is always a valid YAML double-quoted
// scalar meaning the same string. That is a property of the two grammars rather than a coincidence
// worth re-deriving here, and it is why this needs no hand-written escape table to fall behind.
function renderScalar(value: string): string {
  return JSON.stringify(value)
}

/**
 * Renders `PageFacts` back into a front matter block, delimiters included, or the empty string when
 * no field is set.
 *
 * Why this exists at all: the ingest path strips the block out of the chunks and carries the fields on
 * `KbDocument.facts` (`kb-shape.ts:88-97`), so a page read back OUT of the store no longer carries its
 * own declaration as text. The event backstop of `UC-KNOW-22` has to run the SAME checks as the draft
 * chain, because the corpus makes the event checks "the backstop and not the gate"
 * (know-knowledge-and-context-architecture.md:644-645) rather than a second opinion, and those checks
 * parse a page. Rendering the stored facts back into a block is what lets one set of checks serve both
 * runs; a second set of checks that read fields instead would drift from the first, and then the two
 * halves of one gate would disagree about what "the mechanical checks passed" means.
 *
 * The round trip through `parseFrontMatter` is the contract, and it holds for every `PageFacts` the
 * parser itself produces. Three things it does not promise, all because the parser normalises them
 * away rather than because of anything decided here: a value with surrounding whitespace comes back
 * trimmed, an empty `codePaths` list renders no block, since the parser folds an empty list into
 * an absent record, and a fact set carrying BOTH a code path and `describesNoCode` comes back
 * carrying only the path, since one key cannot render two states.
 *
 * **The one thing that does not round trip, and it matters to the report a person reads:**
 * `ParsedPage` reports `malformed` separately from the facts (`front-matter.ts:48-52`), `PageFacts`
 * carries no such field and the store keeps no such flag. So a page whose declaration was unreadable
 * inside the draft chain reads back out of the store as a page that declared nothing. Both are
 * findings, so the backstop still reports that page; it reports it as "absent" where the chain said
 * "unreadable". Recorded here because the two send the page's author to different fixes.
 */
export function renderFrontMatter(facts: PageFacts): string {
  const lines: string[] = []
  if (facts.copyState) {
    lines.push(`copy-state: ${renderScalar(facts.copyState)}`)
  }
  if (facts.origin) {
    lines.push(`origin: ${renderScalar(facts.origin)}`)
  }
  if (facts.describesNoCode && !(facts.codePaths && facts.codePaths.length > 0)) {
    // The two states share the key, so only one of them can be rendered, and the list wins when a
    // fact set carries both: a page that records a path describes code whatever else it declares.
    // Quoted like every other scalar here, and the parser folds the quotes away again.
    lines.push(`code-paths: ${renderScalar(NO_CODE_PATHS)}`)
  }
  if (facts.codePaths && facts.codePaths.length > 0) {
    lines.push('code-paths:')
    for (const path of facts.codePaths) {
      // `repo:glob`, the same one-string shape `readCodePath` accepts, so the rendered block is a
      // block the parser reads rather than a second dialect. It splits at the FIRST colon, so a glob
      // holding one survives the join and a repo never can hold one.
      lines.push(`  - ${renderScalar(`${path.repo}:${path.glob}`)}`)
    }
  }
  // The empty string rather than an empty block, because the caller PREPENDS this to a page body: an
  // empty `---\n---\n` would put a blank record on every stored page that declares nothing, and
  // `loadMapping` would then have to tell a blank block from an absent one on behalf of every reader.
  if (lines.length === 0) {
    return ''
  }
  // The trailing newline is part of the block, so `renderFrontMatter(facts) + body` is a well-formed
  // page with no join logic at the call site.
  return [FENCE, ...lines, FENCE, ''].join('\n')
}

// No `hasFrontMatter` here, and its absence is the point: it was an export nothing outside this file's
// own spec ever called, justified by a doc comment about "a caller that only needs that answer" that
// did not exist. The distinction it was written for, a record that is PRESENT but unreadable against
// one that is ABSENT, is carried by `ParsedPage.malformed` next to the facts, which is where the
// checks read it (`front-matter.ts:48-52`); a second way to ask the same question would only invite a
// check to ask it without the facts. `the module surface` in `front-matter.spec.ts` fails on the next
// runtime export that nothing calls.
