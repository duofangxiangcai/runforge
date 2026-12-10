import { isLegacyChunkFormat, joinChunks } from '../chunking'
import { parseFrontMatter, renderFrontMatter } from '../front-matter'
import type { KbChunk, KbDocument } from '../kb-shape'
import { runMechanicalChecks, runReportOnlyChecks } from './checks/run-checks'
import { GRANT_TRAILER, readGrantTrailers, verifyWriteReceipt } from './write-grant'
import type { BypassFinding, CorpusPage, EventFinding, Layer, WikiPageEvent } from './write-shapes'

// The backstop checks of `UC-KNOW-22`, D7's pure half (WP-39.6). "The wiki platform fires an event on
// a page create, update and delete. No continuous integration runs on a wiki. The checks inside the
// draft chain block a draft. The checks on the event run on whatever landed. The event checks are the
// backstop and not the gate. Treating them as the gate for a human edit would be the older and weaker
// model." (know-knowledge-and-context-architecture.md:643-645).
//
// Two properties follow from that paragraph and they pull in opposite directions, which is why both
// are written down here rather than only the first:
//
//   * This run is the ONLY one that can see a bypass. The chain cannot: a page that never entered the
//     chain leaves no trace in it. So the grant trailer settled in plan decision 3 is checked here and
//     nowhere else, and it answers the corpus's own open question that "nothing in the store shows
//     which pages skipped it" (`:970-972`).
//   * It is a REPORT and not a refusal. Nothing here blocks anything: the write has already landed.
//     The only way this code can fail is by producing a list nobody reads, either because it is empty
//     when it should not be or because it is permanently non-empty (plan decision 6). The mirrored
//     exemption below exists for the second reason and it is checked first.
//
// The mechanical checks are NOT reimplemented here. `runMechanicalChecks` is the shared composition
// for exactly this reason (`checks/run-checks.ts:5-20`): a backstop that ran a different set of checks
// than the gate would be a second opinion, and the two would then disagree about what "the mechanical
// checks passed" means.
//
// It runs a SECOND list on top of that one, `runReportOnlyChecks`, and that is not the drift the
// paragraph above refuses. Those checks are worth reading and are not worth blocking a write over, so
// nothing they return may reach `Draft.checks`: a finding in the list the gate reads stops the write
// and spends a repair round on it. This run refuses nothing at all, and the two lists are still
// composed in one place rather than here.
//
// **Which is why what comes back says whether it is a remark.** The two lists produce the same
// shape, and a reader handed one flat list had no way to tell a page that may not exist as it stands
// from a page somebody is merely asked to look at: the audit row of a remark-only event read
// `denied`, and every remark arrived as a warning, on every event, forever. See `ReportedFinding`.
//
// Pure: no store, no clock, no I/O. `wiki-event.service.ts` is the impure half that reads the store,
// re-indexes, invalidates the caches and writes the audit row.

// A finding plus the one thing the two lists differ in. `remark: true` is what came out of
// `runReportOnlyChecks`: true as reported, and never a reason to change anything, the repository half
// of the code-path record being the whole of it today. Everything else is a finding the draft chain
// would have refused the write over, plus the bypass finding, which nothing can refuse over because
// the write has already landed but which is the most serious thing this run can say.
//
// **Absent rather than `remark: false`, and the asymmetry is the point.** A finding that does not say
// it is a remark is treated as blocking, so the direction a forgotten tag fails in is a report that
// says too much, never one that quietly downgrades a bypass. It also keeps this type assignable both
// ways with `EventFinding`, so a consumer that does not care is unchanged.
//
// **Its proper home is `EventFinding` in `write-shapes.ts`**, as a required two-valued severity that
// makes every producer of a finding decide. That file is the seam three packages share and it was not
// this fix's to edit, so the field is declared here on what this function returns; the report on this
// fix asks for the move.
export type ReportedFinding = EventFinding & { remark?: true }

export interface EventCheckInput {
  event: WikiPageEvent
  // The page as it landed. Absent for a delete event, which has no page left to read.
  landed?: CorpusPage
  // The pages already in the store, for the duplicate check. Required by `runMechanicalChecks` on
  // purpose (`checks/run-checks.ts:26-29`): a caller that has not loaded the corpus would otherwise
  // get a clean result from a check that never ran.
  corpus: CorpusPage[]
  // The receipt secret, non-optional. A deployment without one cannot tell an authorized write from a
  // bypass at all, and that is a fact about the deployment rather than about a page, so it is reported
  // by the service instead of being smuggled in here as a page finding for every page.
  receiptSecret: string
  imported?: ReadonlySet<string>
  // The directories this deployment reads code out of (`CODE_SEARCH_ROOTS`), for the repository
  // half of the code-path record (`checks/code-path-record.ts`'s `checkRecordedRepositories`).
  //
  // The check reports a repository no configured root answers to, which is a REMARK and never a
  // refusal, so it sits in `runReportOnlyChecks` and nothing it says may reach `Draft.checks`
  // (`checks/run-checks.ts`). A caller that leaves this field out silences the check entirely, and
  // that is the quiet direction rather than a safe one: the gate does not run the blocking half over
  // an estate at all any more, so there is no second answer to fall back on.
  //
  // Optional, and absent means the same as empty, exactly as it does on the check: a caller that
  // does not know the estate must not turn every recorded repository into a finding, and a
  // deployment configured with no root knows no repository rather than knowing that every recorded
  // one is wrong.
  codeRoots?: readonly string[]
  // The repository names an operator has accepted as genuinely foreign, so the remark about them
  // stops repeating on every event that touches the page. Passed straight through to
  // `runReportOnlyChecks`, which is where the rule and its limits are written down.
  excusedRepositories?: readonly string[]
}

/**
 * True when the page declares itself mirrored, which exempts it from every check below.
 *
 * It reads the PARSED fact and never the page text, and that is load-bearing rather than incidental,
 * the same choice `checks/code-path-record.ts:50-56` makes: an unreadable block that happens to
 * contain the word `mirrored` yields no fact at all, so it cannot claim the exemption. A page must not
 * be able to buy its way out of the whole backstop by breaking the very block the checks read.
 */
export function isMirroredPage(page: CorpusPage): boolean {
  return parseFrontMatter(page.content).facts.copyState === 'mirrored'
}

// The anchor `chunkByHeading` gives the text before the first heading of a page (`chunking.ts`).
const INTRO_ANCHOR = '(intro)'

// Puts ONE heading marker back on the chunk that opens a section, for a document ingested before
// `chunkByHeading` kept the heading line (`isLegacyChunkFormat`); a document of the current format
// carries its heading lines and is not passed through here. The ingest key carries the chunk format
// (`kb-ingestor.ts`'s `skipKey`), so the first refresh after the format changed rewrites every stored
// document once; this serves the old-format documents a reader still holds until that refresh. It
// restores only the marker, and at level 1, since the old chunks kept neither the `#` nor the level;
// the paragraph breaks those chunks also dropped are `joinChunks`'s to put back, given `legacy`.
//
// The hole it closes: the old chunks kept a heading's TEXT and dropped its `#` markers, so a page
// rebuilt out of them carries no heading syntax at all. The duplicate check skips a line if and
// only if it matches an ATX heading (`checks/literal-duplicate.ts`), so without the marker the same
// heading is skipped on the chain's run of the checks and compared on the event's run. Two runs of
// one check reading the page differently is exactly the drift `runMechanicalChecks` exists to
// prevent, and it is the reason this belongs here rather than in either check.
//
// Only the piece that actually carries the heading: `boundChunkSize` splits a long section into
// several chunks that all keep its anchor, and marking each of them would invent headings the page
// never had. The test is that the chunk's first line IS the anchor's last segment, which is what
// `chunkByHeading` writes for the opening piece and for nothing else.
//
// A heading whose own text contains `#` is left unmarked, because the anchor is joined with `#` and
// cannot be split back apart. That is the under-marking direction: such a heading is compared as
// prose rather than skipped, which produces at worst a finding a person can dismiss, never a missed
// one.
function withHeadingMarker(chunk: KbChunk): string {
  if (chunk.anchor === INTRO_ANCHOR) return chunk.content
  const heading = chunk.anchor.split('#').pop()
  const lines = chunk.content.split('\n')
  if (heading === undefined || lines[0] !== heading) return chunk.content
  return [`# ${heading}`, ...lines.slice(1)].join('\n')
}

/**
 * Rebuilds the page the checks judge out of what the store holds.
 *
 * The ingest path strips the front matter out of the chunks and carries the fields on
 * `KbDocument.facts` (`kb-shape.ts:88-97`), so the chunks alone are a page that declares nothing.
 * `renderFrontMatter` puts the declaration back at the top, which is what lets one set of checks serve
 * both runs of `UC-KNOW-22` instead of a second set that reads fields and then drifts.
 *
 * The body is the page's normalised Markdown byte for byte (`joinChunks`), headings and their levels
 * included. Normalised and not raw: `normalizeMarkdown` collapses blank-line runs and trailing
 * whitespace before the chunker sees the page, and none of the checks reads either. Byte for byte
 * matters because the prose checks read sentence and paragraph boundaries and the shape check reads
 * heading levels: a rebuild that joined the pieces of a split section with a blank line and brought
 * every heading back at one level gave 6 of the 60 general-wiki pages at 1c806da1 prose findings
 * their source does not have, and changed the shape findings of 19 (L-0074).
 */
export function corpusPageOfDocument(
  doc: KbDocument,
  ref: { wiki: string; page: string; layer: Layer },
): CorpusPage {
  // `joinChunks` sorts on a COPY, and sorts rather than trusts: the store's contract says nothing about the
  // order it hands chunks back in, and a page rebuilt out of order is one whose front matter no longer
  // sits on the first line. A block below the first line is not front matter at all
  // (`front-matter.ts:90-92`), so every declaration would read as absent and every record-owing page
  // would be reported for a record it actually carries.
  // The format is read off the stored chunks, before the markers make old ones look current.
  const legacy = isLegacyChunkFormat(doc.chunks)
  const body = joinChunks(
    legacy
      ? doc.chunks.map((chunk) => ({ ...chunk, content: withHeadingMarker(chunk) }))
      : doc.chunks,
    legacy,
  )
  // `renderFrontMatter` answers '' for facts with no field set, so a document that declares nothing
  // gets no empty block prepended and reads exactly as it is stored.
  return {
    wiki: ref.wiki,
    path: ref.page,
    layer: ref.layer,
    content: `${renderFrontMatter(doc.facts ?? {})}${body}`,
  }
}

/**
 * The backstop over one wiki page event: the bypass finding first, then the mechanical findings in the
 * order `runMechanicalChecks` returns them, then the remarks `runReportOnlyChecks` adds.
 *
 * That order is part of the contract and it is the order a person reads. A page that reached the store
 * raw is a different kind of problem from a page whose record is missing, and it is the one that has
 * to be at the top of the report; a remark about a repository name is the one thing here that nothing
 * would have blocked, so it is at the bottom.
 *
 * A remark carries `remark: true` as well, because the ORDER is not something a consumer can read: a
 * caller deciding an audit outcome or a log level off a position in a list would get it right until
 * the day a second report-only check is added.
 */
export function checkLandedPage(input: EventCheckInput): ReportedFinding[] {
  // THE MIRRORED EXEMPTION FIRST, before the bypass check and before every mechanical check.
  //
  // `UC-KNOW-7` is emphatic and it is about this function: the refresh of a mirrored page is "the one
  // write that no gate sees", "the write lands without a gate", "no review runs on it", "the checks
  // skip the guideline checks for that page" and "the report holds no failure for that page"
  // (`:164-196`). A refresh carries no grant, because there is no chain to mint one, so without this
  // exemption every refresh of every mirrored page would be reported as a bypass forever. That is the
  // failure the corpus names in the same paragraph: "Without the exemption every refresh fills the
  // report with failures that nobody is allowed to fix" (`:170-174`), and it is the permanently
  // non-empty list plan decision 6 refuses for the same reason. A report everybody has learned to
  // ignore reports nothing at all.
  //
  // A delete cannot claim it: there is no landed page whose declaration could, and a deletion of a
  // mirrored page is not a refresh of one.
  if (input.landed && isMirroredPage(input.landed)) {
    return []
  }

  const findings: ReportedFinding[] = []

  // The page a finding names. The landed page's path and the event's page are the same string when a
  // page landed, because the service builds the former from the latter; the event's own page is all
  // there is for a delete.
  const page = input.landed?.path ?? input.event.page

  const bypass = checkBypass(input.event, page, input.receiptSecret)
  if (bypass) {
    // Untagged, so it counts as blocking. Nothing here can block, since this run sees a write that
    // already landed; what the tag says is what KIND of statement a finding is, and "this page did
    // not pass the gate" is the most serious one this file can make.
    findings.push(bypass)
  }

  // Only what landed can be checked mechanically, so a delete contributes the bypass finding and
  // nothing else. That is not a gap: a deleted page has no content to hold a record, and the class
  // decision of `UC-KNOW-12` already forces every removal inside the chain, so a delete that reaches
  // here without a receipt is precisely the raw edit this run exists to see.
  if (input.landed) {
    // ONE input for both lists, built once and handed over twice. The two are halves of one
    // judgement over one page: `runMechanicalChecks` is the list the gate reads as well, and
    // `runReportOnlyChecks` is the list a caller may read only if it refuses nothing over it.
    const checked = {
      drafted: [input.landed],
      corpus: input.corpus,
      imported: input.imported,
      codeRoots: input.codeRoots,
      excusedRepositories: input.excusedRepositories,
    }
    // The blocking findings first and the remarks after them, which is the same principle as the
    // bypass finding being at the top: a page that may not exist as it stands outranks a page a
    // person is merely asked to look at. A reader who stops early stops on what has to be fixed.
    //
    // The remark tag is stamped HERE, at the one place that knows which list a finding came out of.
    // Neither check can say it: the two lists return the same shape, and `code-path-record` is in
    // fact the check name on both a blocking finding and a remark.
    findings.push(...runMechanicalChecks(checked), ...runReportOnlyChecks(checked).map(asRemark))
  }

  return findings
}

// The stamp, as a named function rather than an inline spread, so the call site above reads as the
// two lists it is. A COPY rather than a mutation: the checks are pure and their findings are handed
// out, and a tag written into one in place would be the only impure thing in this file.
const asRemark = (finding: EventFinding): ReportedFinding => ({ ...finding, remark: true })

// The bypass check of plan decision 3, as one function so the three ways a commit can fail it produce
// one shape. Returns null only when a receipt verified.
function checkBypass(
  event: WikiPageEvent,
  page: string,
  receiptSecret: string,
): BypassFinding | null {
  // EVERY trailer, not the last one. A draft is a diff and a diff can touch several pages (plan 5.1
  // point 5), so one authorized commit carries one receipt per page it touches
  // (`gitlab-wiki-writer.ts`). Reading one trailer would report a bypass for every page of a
  // multi-page write but one.
  //
  // An absent message is the same as no trailer, and it is a finding rather than a skip. Failing open
  // here would mean a platform payload that carries no message at all silences the only sight of a raw
  // edit there is, and the shape of a webhook payload is not something this side controls.
  const receipts = event.message ? readGrantTrailers(event.message) : []
  if (receipts.length === 0) {
    return bypassFinding(
      event,
      page,
      `the commit carries no ${GRANT_TRAILER} trailer, so nothing shows this page passed the write gate`,
    )
  }
  // ANY of them has to verify for THIS event's wiki AND THIS event's page. The receipt is signed over
  // the wiki and the page as well as the draft (plan decision 3: "a signature over the draft and
  // page"), and both halves of that binding are load-bearing here: without the wiki, one authorized
  // write anywhere would launder every raw edit everywhere; without the page, one trailer line copied
  // out of any earlier gate commit of this wiki would launder a raw edit of any page in it. The
  // trailer is public to anyone who can read the wiki's git history, which is precisely the actor
  // this backstop exists for (plan decision 2).
  //
  // The event's own page rather than the landed page's path: the page a signature is checked against
  // has to be what the platform says landed, not a string a caller assembled around it. `page` above
  // is only what the finding NAMES.
  const verified = receipts.some((receipt) =>
    verifyWriteReceipt(receipt, event.wiki, event.page, receiptSecret),
  )
  if (!verified) {
    return bypassFinding(
      event,
      page,
      `no ${GRANT_TRAILER} trailer verifies for this wiki and this page, so nothing shows this ` +
        `page passed the write gate`,
    )
  }
  // A verified receipt says a write was authorized once. It says nothing about who may write next,
  // which is why it is checked here and never accepted where a grant belongs
  // (`write-grant.ts`'s `verifyWriteReceipt`).
  return null
}

// The commit is named when the event carries one, because it is the one thing an operator reading this
// report can act on: the page says what to look at, the commit says what to look at it in.
function bypassFinding(event: WikiPageEvent, page: string, detail: string): BypassFinding {
  const where = event.commit ? ` (commit ${event.commit})` : ''
  return { check: 'bypass', page, detail: `${detail}${where}` }
}
