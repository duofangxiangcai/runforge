import { parseUnifiedDiff } from './diff'
import type {
  DiffFile,
  Draft,
  DraftClass,
  DraftPage,
  MechanicalFinding,
  ReviewVerdict,
  WorkspaceMaterial,
} from './write-shapes'
import { sha256Hex } from '../../util/sha256'

// The draft's identity (WP-39.6, D1). Two jobs, and both of them are the same job seen from two
// ends: nobody may confirm one thing and have another thing written.
//
//   * `draftId` decides WHICH write a confirmation names. The id is the content hash over
//     `(wiki, base, patch)` (plan 5.1 point 2), so a changed diff is not a draft whose hash
//     mismatches, it is a DIFFERENT draft, and the confirmation simply does not name it. There is
//     no check to forget, which is the whole reason the id was made the hash rather than a field
//     beside it.
//   * `assembleDraft` decides WHETHER the thing is a draft at all. It is the one place that compares
//     the patch against the pages the workspace handed over, and it refuses the pair when they do
//     not describe each other.
//
// Both are pure and take their timestamp rather than reading a clock: the id has to be reproducible
// from the material alone, and a draft assembled twice from one material has to be one draft.

// Thrown for a patch with nothing in it. Its own type because it is not a malformed patch: the
// material is readable, it simply changes nothing, and an empty draft would pass every mechanical
// check and every class decision on its way to the writer as an authorized write of nothing.
export class EmptyDraftError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EmptyDraftError'
  }
}

// Thrown when the patch and the pages do not describe each other. This is the fail-closed half of
// this file, and the reason it is fatal rather than a finding: the mechanical checks of D3 read
// `pages` and not the patch (`write-shapes.ts:54-56`), so a page the diff touches but the material
// does not carry is a page every check silently skips, and the draft would then report a clean bill
// of health for a page nobody read. The other direction is the same failure mirrored: a page the
// material carries but the diff does not touch is content nobody classified, because the class
// decision of `UC-KNOW-12` reads the diff.
export class DraftMaterialError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DraftMaterialError'
  }
}

// One field of the hashed material, length-prefixed. The prefix is what makes the three fields
// unambiguous: joined plainly, `('general-wiki', 'abc')` and `('example-wik', 'iabc')` are one byte
// stream and would answer one id, and the id is the authorization boundary, so a collision is a
// confirmation transferred to a write it was never given for. A separator instead of a prefix only
// moves the problem, because any separator can occur inside a patch.
//
// The length counts BYTES rather than characters, so a multi-byte page name cannot shift the
// boundary either: `Buffer.byteLength` and the UTF-8 encoding the digest reads are then the same
// measure.
function hashedField(value: string): string {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`
}

// The draft id: sha256, hex, over the wiki, the base and the patch.
//
// The base is in it because a diff means nothing without what it applies to, and the wiki because
// an identical page edit in two project wikis is two different writes (plan 5.1 point 2).
//
// The CHAIN is deliberately not in it. Two chains can legitimately produce a byte-identical draft,
// from two people fixing the same typo or from feedback that undoes itself, and those really are
// the same content. Keeping them apart is the store's job through the `(chain, id)` key, not the
// hash's, and putting the chain in here would instead make a draft unrecognizable across the very
// two calls `UC-KNOW-10` needs it to survive.
export function draftId(wiki: string, base: string, patch: string): string {
  const material = `${hashedField(wiki)}${hashedField(base)}${hashedField(patch)}`
  return sha256Hex(material)
}

// Everything a draft needs that the workspace does not supply. The class and the checks are decided
// by D2 and D3 and handed in, so this module neither classifies nor judges: it only assembles, which
// keeps the one impure decision (which pages the material carries) out of the classifier.
export interface AssembleDraftInput {
  chain: string
  material: WorkspaceMaterial
  class: DraftClass
  checks: MechanicalFinding[]
  rounds: number
  reviewRounds: number
  // What the doc-review agent said, and how many attempts it took. Both are INPUTS here, like the
  // class and the checks above, and for the same reason: the reviewer is a port, a port call is
  // I/O, and this function has none. The service that holds the ports runs the review and hands
  // the answer back in (`write-gate.service.ts`), which is what keeps one material assembling to
  // one draft however often it is done.
  //
  // Optional because the reviewer is not always asked: a mechanical finding refuses the draft one
  // step before the review, and "a check that code can run never goes to an agent"
  // (know-knowledge-and-context-architecture.md:810). That draft carries `reviewRounds: 0` and no
  // verdict at all (`write-shapes.ts`'s `Draft.review`).
  review?: ReviewVerdict
  capped: boolean
  createdAt: string
}

// The paths a draft leaves behind as content, which is every added and modified path. A removed path
// is deliberately not one of them: it has no content left to check, and the class decision has
// already forced it (`write-shapes.ts:58-59`).
function contentPaths(files: DiffFile[]): Set<string> {
  return new Set(files.filter((file) => file.kind !== 'removed').map((file) => file.path))
}

function removedPaths(files: DiffFile[]): Set<string> {
  return new Set(files.filter((file) => file.kind === 'removed').map((file) => file.path))
}

// The pages the material carries, refusing a path it carries twice. Two pages for one path mean two
// different answers to "what does this page say now", and the checks would judge whichever one they
// happened to read first.
function carriedPaths(pages: DraftPage[]): Set<string> {
  const carried = new Set<string>()
  for (const page of pages) {
    if (carried.has(page.path)) {
      throw new DraftMaterialError(
        `The material carries more than one page for "${page.path}". One path is one page, ` +
          `because the mechanical checks judge the page the material hands them.`,
      )
    }
    carried.add(page.path)
  }
  return carried
}

// The self-description rule, in both directions. Comparison is byte for byte and not normalized:
// `parseUnifiedDiff` already answers forward-slashed repo-relative paths, and a material that spells
// the same page a second way is refused rather than matched, which is the direction that fails
// closed. The alternative is a check reading a page it believes is the one the diff touched.
function assertMaterialDescribesItself(files: DiffFile[], pages: DraftPage[]): void {
  const content = contentPaths(files)
  const removed = removedPaths(files)
  const carried = carriedPaths(pages)

  for (const path of content) {
    if (!carried.has(path)) {
      throw new DraftMaterialError(
        `The diff writes "${path}" but the material carries no page for it. Every mechanical ` +
          `check reads the material, so this page would be skipped rather than judged.`,
      )
    }
  }

  for (const path of carried) {
    if (content.has(path)) {
      continue
    }
    if (removed.has(path)) {
      throw new DraftMaterialError(
        `The material carries a page for "${path}", which the diff removes. A removed page has ` +
          `no content left to check.`,
      )
    }
    throw new DraftMaterialError(
      `The material carries a page for "${path}", which the diff does not touch. The class ` +
        `decision reads the diff, so this content would reach the wiki unclassified.`,
    )
  }
}

// Assembles the material into a draft, or refuses it. Pure and without I/O: `createdAt` is handed in
// rather than read from a clock, so one material assembles to one draft however often it is done.
//
// A `MalformedPatchError` from the parser is deliberately not caught. That parser fails closed for
// the same reason this function does, and swallowing it here would produce a draft whose empty file
// list reads as "this draft changes nothing anybody has to answer for".
export function assembleDraft(input: AssembleDraftInput): Draft {
  const { material } = input
  if (material.patch.trim() === '') {
    throw new EmptyDraftError(
      'A draft with an empty patch changes nothing, so there is nothing to review, classify or ' +
        'confirm. It is refused here rather than authorized as a write of nothing.',
    )
  }

  const files = parseUnifiedDiff(material.patch)
  assertMaterialDescribesItself(files, material.pages)

  return {
    chain: input.chain,
    id: draftId(material.wiki, material.base, material.patch),
    wiki: material.wiki,
    base: material.base,
    patch: material.patch,
    files,
    // Copied rather than referenced, so the draft cannot change under a caller that keeps editing
    // the material it handed over. The id was taken from the patch, and content that no longer
    // matches its own hash is exactly what the id exists to make impossible.
    pages: material.pages.map((page) => ({ ...page })),
    rounds: input.rounds,
    reviewRounds: input.reviewRounds,
    // Spread rather than assigned, so a draft nobody reviewed carries NO `review` key instead of a
    // key holding `undefined`. The difference outlives this line: the store clones a draft with
    // `structuredClone`, which keeps such a key, and "does this draft carry a verdict" is then
    // answered differently by a presence check and by a value check. One of those two readings
    // would let an unreviewed draft look reviewed.
    ...(input.review === undefined ? {} : { review: input.review }),
    class: input.class,
    checks: [...input.checks],
    capped: input.capped,
    createdAt: input.createdAt,
  }
}
