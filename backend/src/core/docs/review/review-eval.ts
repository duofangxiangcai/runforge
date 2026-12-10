import { z } from 'zod'
import { DocReviewAgent } from './doc-review.agent'
import { autoApprove } from './auto-approve'
import type { TextGenerationService } from '../../textgen/textgen.service'
import type {
  CorpusPage,
  DocReviewRequest,
  DraftPage,
  TicketMaterial,
} from '../../kb/write/write-shapes'

// The harness the six graded datasets share (`WP-40.6`, task 15). It lives here, in
// `core/docs/review/`, rather than in `src/eval/uc/`, because adding a dataset to that seam must
// edit no existing file: six datasets importing one helper from this package keeps that true.
//
// **`reviewCaseRunner` keeps the reviewer's model injected, for unit specs.** A spec supplies the
// JSON string its stand-in returns, so a green run proves the path from a rendered request to a read
// verdict (prompt assembly, JSON reading, the auto-approval rule) and never a model's judgement. The
// graded datasets use `realReviewCaseRunner` instead, which asks the real `DocReviewAgent`.
//
// **`autoApproved` is reported, not hidden.** A case that `autoApprove` settles never reaches the
// reviewer at all, so a dataset that could not tell "the reviewer approved" from "nobody was asked"
// would score a reviewer for a judgement it never made. `UC-KNOW-27` exists to catch exactly that
// class of mistake from the other direction: a reviewer that always approves must still fail there.

export interface ReviewCaseInput {
  pages: DraftPage[]
  patch?: string
  userPrompt?: string
  ticket?: TicketMaterial
  // The lower-layer context, filled the way production fills it (`lowerLayerPages`).
  lowerLayers?: CorpusPage[]
}

// The schema all six `reviewCaseRunner`-backed capabilities (`UC-DOCGL-6/8/9/10/11/12`) and
// `UC-KNOW-27` declare as their `inputSchema` — one definition next to the input it describes, so
// the six datasets sharing this harness cannot drift into six slightly different checks of the same
// shape. `modelAnswer` is not part of `ReviewCaseInput` itself (each capability reads it directly to
// build its own stand-in), but every case that reaches this harness supplies one, so it is declared
// here too rather than left for each capability to repeat.
export const reviewCaseInputSchema = z.object({
  pages: z.array(z.object({ path: z.string(), content: z.string() })),
  patch: z.string().optional(),
  userPrompt: z.string().optional(),
  ticket: z
    .object({
      ref: z.string(),
      details: z.string(),
      agreedSpecs: z.array(z.string()),
      mergeRequestComments: z.array(z.string()),
      implementationSummary: z.string(),
      commits: z.array(z.object({ hash: z.string(), repository: z.string() })),
    })
    .optional(),
  modelAnswer: z.string().optional(),
})

export interface ReviewCaseReport {
  verdict: 'approved' | 'refused'
  detail: string
  autoApproved: boolean
}

export const isReviewCaseReport = (output: unknown): output is ReviewCaseReport =>
  !!output &&
  typeof output === 'object' &&
  ((output as ReviewCaseReport).verdict === 'approved' ||
    (output as ReviewCaseReport).verdict === 'refused') &&
  typeof (output as ReviewCaseReport).autoApproved === 'boolean'

// A unified diff line's own leading character says what it is, except for the `---`/`+++` file
// headers, which start with three of the same character and count as neither an addition nor a
// removal.
const countedLines = (patch: string, prefix: '+' | '-'): number =>
  patch
    .split('\n')
    .filter((line) => line.startsWith(prefix) && !line.startsWith(`${prefix}${prefix}${prefix}`))
    .length

export const requestOf = (input: ReviewCaseInput): DocReviewRequest => {
  // No patch at all is not a removals-only draft: it is a case that has not bothered to spell out a
  // diff, and treating its files as `addedLines: 0` would run it through `autoApprove`'s
  // removals-only branch by omission rather than by the case's own design. So an absent patch is
  // read as a draft that only adds, which sends it to the reviewer.
  const hasPatch = input.patch !== undefined
  const added = hasPatch ? countedLines(input.patch as string, '+') : 1
  const removed = hasPatch ? countedLines(input.patch as string, '-') : 0

  return {
    draft: {
      chain: 'eval',
      id: 'eval',
      wiki: 'eval',
      base: 'eval',
      patch: input.patch ?? '',
      files: input.pages.map((page) => ({
        path: page.path,
        // `added > 0` reaches `DocReviewAgent` through the "sends a draft that adds anything to the
        // reviewer" branch; `added === 0` (a patch with only `-` lines, or no patch at all handled
        // above) is what lets a removals-only, human-in-the-loop case reach `autoApprove`'s second
        // rule instead.
        kind: added > 0 ? ('added' as const) : ('modified' as const),
        addedLines: added,
        removedLines: removed,
      })),
      pages: input.pages,
      rounds: 0,
      reviewRounds: 0,
      class: { kind: 'free' },
      checks: [],
      capped: false,
      createdAt: '2026-09-11T00:00:00.000Z',
    },
    ...(input.userPrompt === undefined ? {} : { userPrompt: input.userPrompt }),
    ...(input.ticket === undefined ? {} : { ticket: input.ticket }),
    ...(input.lowerLayers === undefined || input.lowerLayers.length === 0
      ? {}
      : { lowerLayers: input.lowerLayers }),
  }
}

export function reviewCaseRunner(
  answerOf: (input: ReviewCaseInput) => string,
): (input: ReviewCaseInput) => Promise<ReviewCaseReport> {
  return async (input) => {
    const request = requestOf(input)

    const settled = autoApprove(request)
    if (settled !== null) {
      return { verdict: 'approved', detail: 'the harness settled this draft', autoApproved: true }
    }

    // `as unknown as TextGenerationService`, not a plain `as`: the fake shares only two of the
    // class's members, which the compiler correctly reads as too little overlap to be a mistake
    // rather than a deliberate stand-in. The same double cast is how every other fake in this
    // backend narrows `TextGenerationService` down to the two methods a caller actually uses.
    const textgen = {
      available: () => true,
      generate: async () => answerOf(input),
    } as unknown as TextGenerationService

    const verdict = await new DocReviewAgent(textgen).review(request)
    return {
      verdict: verdict.kind === 'approved' ? 'approved' : 'refused',
      detail: verdict.kind === 'approved' ? '' : verdict.detail,
      autoApproved: false,
    }
  }
}

// The same path with the REAL reviewer: the agent the write gate asks, on its admitted model. An
// outage (no model bound, or admission refused) is not a reading of the draft, so it throws and the
// eval runner records the case as errored, never as a `refused` verdict a grader would score.
export function realReviewCaseRunner(
  agent: Pick<DocReviewAgent, 'review'>,
): (input: ReviewCaseInput) => Promise<ReviewCaseReport> {
  return async (input) => {
    const request = requestOf(input)
    if (autoApprove(request) !== null) {
      return { verdict: 'approved', detail: 'the harness settled this draft', autoApproved: true }
    }
    const verdict = await agent.review(request)
    if (verdict.kind === 'refused' && verdict.outage) {
      throw new Error(`the doc reviewer could not read the draft: ${verdict.detail} (outage)`)
    }
    return {
      verdict: verdict.kind === 'approved' ? 'approved' : 'refused',
      detail: verdict.kind === 'approved' ? '' : verdict.detail,
      autoApproved: false,
    }
  }
}
