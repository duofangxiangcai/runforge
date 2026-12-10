import { PARAMTYPES_METADATA, SELF_DECLARED_DEPS_METADATA } from '@nestjs/common/constants'
import { ucScenario } from '../../testing/uc-scenario'
import { ANSWER_GENERATOR } from '../../kb/kb.module'
import { AnswerLane, DOCUMENT_THE_ANSWER_OFFER } from './answer'
import { draftViewOf } from './draft-view'
import type { AnswerEvent, KbAnswerGenerator } from '../../kb/answer/answer.types'
import type { Draft } from '../../kb/write/write-shapes'

// The generator the lane answers through, written out here rather than shared with
// `answer.spec.ts`: what it yields is the INPUT of this case, and a shared fake hides which answer
// the case depends on. It records what it was asked, so "the researched answer" is the answer to
// the question the user actually asked.
class RecordingGenerator implements KbAnswerGenerator {
  readonly asked: { question: string; username: string }[] = []

  async *generate(question: string, username: string): AsyncIterable<AnswerEvent> {
    this.asked.push({ question, username })
    yield { type: 'token', text: 'The write gate mints one grant per draft, and it is single use.' }
    yield {
      type: 'citations',
      citations: [{ documentId: 'gitlab:kb/write', anchor: 'h1', label: 'The write gate' }],
    }
    yield { type: 'done' }
  }
}

ucScenario(
  {
    uc: 'UC-DOCAG-7',
    anchor: 'e7d88dd7',
    scenario: 'An answer to the user is not a documentation change',
  },
  async () => {
    // "Given a question of the user about a topic / When the agent returns the researched answer"
    const generator = new RecordingGenerator()
    const outcome = await new AnswerLane(generator).answer('how does the grant work?', 'malte')

    expect(generator.asked).toEqual([{ question: 'how does the grant work?', username: 'malte' }])
    expect(outcome).toEqual({
      kind: 'answered',
      answer: 'The write gate mints one grant per draft, and it is single use.',
      citations: [{ documentId: 'gitlab:kb/write', anchor: 'h1', label: 'The write gate' }],
      // "And the agent offers to document the answer": one sentence, and nothing else. The offer is
      // an invitation to make a request, not a draft that was quietly prepared in advance.
      offer: DOCUMENT_THE_ANSWER_OFFER,
    })

    // "Then the knowledge base stays unchanged", first as a reachability fact about this outcome.
    // The whole key set, not an absence check per key: `not.toHaveProperty('chain')` holds for
    // every implementation of a type that has no such key, so it can never redden. This can: a
    // member that grows a chain, a draft or a grant field fails here on the day it is added.
    expect(Object.keys(outcome).sort()).toEqual(['answer', 'citations', 'kind', 'offer'])

    // And then structurally, which is the half worth having. A spy count on a write gate would say
    // "this run wrote nothing"; the constructor says the lane holds nothing it could write with, so
    // the scenario is claimed over every call and not over this one.
    const declared = (Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, AnswerLane) ?? []) as {
      index: number
      param: unknown
    }[]
    expect(declared.map((dep) => dep.param)).toEqual([ANSWER_GENERATOR])
    const paramtypes = (Reflect.getMetadata(PARAMTYPES_METADATA, AnswerLane) ?? []) as {
      name: string
    }[]
    expect(paramtypes.map((type) => type.name)).toEqual(['Object'])
  },
)

// The anchor below comes from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5 --stubs`,
// read on 2026-09-11. Re-read it from that command if the scenario line in the corpus is ever
// edited; never retype it from memory.

// The patch removes TWO lines from `guidelines/node.md`, and the `files` entry below says one. The
// disagreement is deliberate: it is what makes the claim able to tell an implementation that reads
// the patch from one that reads the `DiffFile` counts or the change set. An implementation reading
// the claim would answer 1 for both numbers asserted further down.
const PATCH = [
  'diff --git a/guidelines/node.md b/guidelines/node.md',
  '--- a/guidelines/node.md',
  '+++ b/guidelines/node.md',
  '@@ -1,4 +1,2 @@',
  ' # Node',
  '-The rule holds for the parser only, not for the writer.',
  '-The writer follows in a later revision.',
  '+The rule holds for the parser.',
  '',
].join('\n')

// The fixture is written out here rather than shared with `draft-view.spec.ts`, for the reason
// `uc-know-31.spec.ts` gives about its fakes: what it answers IS the input of the case, and a shared
// fixture hides which answer a claim depends on.
const passed: Draft = {
  chain: 'chain-1',
  id: 'draft-1',
  wiki: 'general-wiki',
  base: '4f2b8c1',
  patch: PATCH,
  files: [
    // Deliberately 1 where the patch removes 2, see the note above the patch.
    { path: 'guidelines/node.md', kind: 'modified', addedLines: 1, removedLines: 1 },
    // A second file the patch never touches. It proves the per-file count and the patch's line list
    // are two different readings: this one contributes no removed line at all.
    { path: 'guidelines/vue.md', kind: 'added', addedLines: 2, removedLines: 0 },
  ],
  pages: [
    { path: 'guidelines/node.md', content: '# Node\nThe rule holds for the parser.\n' },
    { path: 'guidelines/vue.md', content: '# Vue\n' },
  ],
  rounds: 0,
  reviewRounds: 1,
  review: { kind: 'approved' },
  class: { kind: 'free' },
  checks: [],
  capped: false,
  createdAt: '2026-09-11T00:00:00.000Z',
}

ucScenario(
  {
    uc: 'UC-DOCAG-7',
    anchor: '6fdd7a32',
    scenario: 'The draft names its target locations',
  },
  () => {
    const view = draftViewOf(passed)

    // "the draft names the target file path of each piece of text": one entry per file of the
    // draft, and the path is the file's, not a heading the model wrote above the text.
    expect(view.pieces.map((piece) => piece.path)).toEqual([
      'guidelines/node.md',
      'guidelines/vue.md',
    ])

    // "the draft names the lines that the change removes": read from the patch by `removedLinesOf`,
    // never from what the change set CLAIMED it would remove, and never from the `DiffFile` counts.
    // The patch says two lines while `files[0].removedLines` says one, so this list can only be the
    // patch's answer.
    expect(view.removedLines).toEqual([
      'The rule holds for the parser only, not for the writer.',
      'The writer follows in a later revision.',
    ])

    // The other side of the same disagreement: the per-file count stays the `DiffFile`'s answer,
    // which is the number the class decision forced on, and the file the patch never touches
    // contributes neither a count nor a line.
    expect(view.pieces[0].removedLineCount).toBe(1)
    expect(view.pieces[1]).toEqual({
      path: 'guidelines/vue.md',
      kind: 'added',
      content: '# Vue\n',
      removedLineCount: 0,
    })

    // "the draft is machine-readable": every field a caller reads is a plain value it can act on,
    // never a rendered sentence about the change. `DraftView` carries this at the type level and
    // the compiler asserts the rest; these two are the runtime half, on the two fields a renderer
    // would be tempted to turn into prose.
    for (const piece of view.pieces) expect(typeof piece.path).toBe('string')
    expect(view.removedLines.every((line) => typeof line === 'string')).toBe(true)
  },
)

// The scenario's first clause, "the agent takes the location from the existing structure and the
// guidelines", is `placeOf`'s (`placement.ts`) and is proved in `placement.spec.ts` against the
// layer rule table. The paths in the fixture above are such placed paths; this file claims what the
// VIEW answers.
