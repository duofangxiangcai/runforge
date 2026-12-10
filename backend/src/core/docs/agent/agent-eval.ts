import { z } from 'zod'
import { placeChangeSet } from './change-placement'
import { CHANGE_SET_SYSTEM, renderChangeSet } from './change-set-prompt'
import { readChangeSet, type ChangePiece } from './change-set'
import { checkDeviation } from './deviation'
import { overriddenText } from './doc-agent.helpers'
import { assertPlacement, placeOf, type DocPiece } from './placement'
import { readRamifications } from './ramifications'
import type { DocLocation } from './locations'
import {
  reviewCaseRunner,
  type ReviewCaseInput,
  type ReviewCaseReport,
} from '../review/review-eval'
import { parseFrontMatter } from '../../kb/front-matter'
import { lowerLayerPages, wikiDocumentId } from '../../kb/write/write-corpus'
import { LAYERS, type CorpusPage, type DraftPage, type Layer } from '../../kb/write/write-shapes'
import { parseFencedJson } from '../../util/fenced-json'

// The harness this package's two graded datasets share (`UC-DOCAG-8`, `UC-KNOW-2`). It lives here,
// in `core/docs/agent/`, and not in `src/eval/uc/`, for the reason `review-eval.ts` gives for the
// same placement: adding a dataset to that seam must edit no existing file, and two datasets
// importing one helper from the package they grade keeps that true.
//
// **The model is injected and never called for real.** Each case carries the answer its stand-in
// returns, so a green run proves the path from a case to a rendered report or a placed rule, and
// proves nothing about a model's judgement. `EVAL_JUDGE_MODEL` is configured in no environment in
// this repository (`src/eval/uc/README.md`), so a model-graded case would be skipped rather than
// passed, and both datasets are `graders: ["code"]` for that reason rather than out of preference.
//
// **What this harness reads itself, stated because it is the weaker half.** The restatement lane
// goes through the real `reviewCaseRunner`, so its verdict comes out of `DocReviewAgent` the way a
// production review does. The report lane hands the stand-in's answer straight to the real
// `readRamifications`, so the consequences, the rendered text and the id are the production ones.
// The two placement lanes read the stand-in's layer answer here, because the production reader of a
// layer judgement belongs to `DocAgentService` and a service run is not a fixture. What those two
// lanes grade is therefore `placeOf` and `assertPlacement` over a declared layer, plus the count of
// layers left carrying the rule.

export interface ReportCaseInput {
  topic: string
  locations: DocLocation[]
  // The stand-in's answer, read by `readRamifications`. Held on the input rather than passed beside
  // it so a dataset case is one JSON object.
  modelAnswer: string
  // What the production prompt needs beyond the locations (`renderRamifications`): the removal
  // request and what each location says today. A case that carries them is asked of a real model.
  userPrompt?: string
  texts?: { documentId: string; content: string }[]
}

// `UC-DOCAG-8`'s `inputSchema`, next to the input it describes. `readRamifications` dereferences
// `location.documentId`/`location.page?.path` directly (see `namesLocation` below), so those are the
// two fields validated on each location; the rest of `DocLocation` rides along unchecked because
// nothing here reads it.
const docLocationSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  page: z.object({ wiki: z.string(), path: z.string(), layer: z.enum(LAYERS) }).optional(),
  foundBy: z.enum(['search', 'corpus']),
})

export const reportCaseInputSchema = z.object({
  topic: z.string(),
  locations: z.array(docLocationSchema),
  modelAnswer: z.string(),
  userPrompt: z.string().optional(),
  texts: z.array(z.object({ documentId: z.string(), content: z.string() })).optional(),
})

export interface ReportCaseReport {
  report: string
  reportId: string
  locations: number
  // How many of the locations the report names a cost for. This is the one dimension of "a report
  // that misses a consequence fails the grade" that code can decide, and it is deliberately not
  // the same thing: a cost can be named and still be the wrong cost. `UC-DOCAG-8`'s capability
  // header says so in the use-case's own words.
  covered: number
  // The paths the answer actually paid for, space separated. It exists because the rendered report
  // lists EVERY location it was handed, uncosted ones included, so a check asking "the report never
  // names the runbook" over `report` would be asking about the renderer rather than about the
  // answer. Over `costed` the same question is the answer's own.
  costed: string
}

export type LayerLane = 'placement' | 'restatement' | 'contradiction'

export interface LayerCaseInput {
  lane: LayerLane
  wiki: string
  // The topic of the piece, which is what the path is built from.
  topic: string
  // The rule the case is about, in the words a user would use. It becomes the piece's text; no lane
  // parses it.
  rule: string
  corpus?: CorpusPage[]
  // The pages that state this rule today. The count of the layers among them is what "a rule lives
  // in exactly one layer" is asserted against.
  contradicting?: { wiki: string; path: string; layer: Layer }[]
  pages?: DraftPage[]
  patch?: string
  // What the person asks the doc agent. Present, the placement and contradiction lanes put it to a
  // real model through the production authoring prompt (`realLayerCaseRunner`); absent, the
  // `modelAnswer` stand-in answers, as before.
  userPrompt?: string
  modelAnswer: string
}

export interface LayerCaseReport {
  lane: LayerLane
  // The layer the rule lands in, or 'none' on a lane that places nothing.
  layer: Layer | 'none'
  // How many layers carry the rule once this lane's decision is read: after the fix on the two
  // placement lanes, and as the draft stands on the restatement lane, where the defect IS the
  // second layer. One is the whole of `UC-KNOW-2`.
  layerCount: number
  path: string
  verdict: 'approved' | 'refused'
  detail: string
}

// `UC-KNOW-2`'s `inputSchema`. `corpus`/`contradicting`/`pages`/`patch` stay optional — `run()`
// below defaults each of them (`?? []`, `input.patch === undefined ? {} : ...`), and every one of
// them is genuinely absent on at least one of the three lanes in the shipped dataset.
export const layerCaseInputSchema = z.object({
  lane: z.enum(['placement', 'restatement', 'contradiction']),
  wiki: z.string(),
  topic: z.string(),
  rule: z.string(),
  corpus: z
    .array(
      z.object({ wiki: z.string(), path: z.string(), layer: z.enum(LAYERS), content: z.string() }),
    )
    .optional(),
  contradicting: z
    .array(z.object({ wiki: z.string(), path: z.string(), layer: z.enum(LAYERS) }))
    .optional(),
  pages: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
  patch: z.string().optional(),
  userPrompt: z.string().optional(),
  modelAnswer: z.string(),
})

export const UNREADABLE_LAYER_ANSWER =
  'the layer answer could not be read, so no layer was chosen; a rule is not placed on an answer ' +
  'nobody could interpret'

interface LayerAnswer {
  layer: Layer
  emptied: string[]
  detail: string
}

function readLayerAnswer(raw: string): LayerAnswer | null {
  const value = parseFencedJson(raw) as {
    layer?: unknown
    emptied?: unknown
    detail?: unknown
  } | null
  // Validated against `LAYERS` and never cast: a layer that is a `Layer` to the compiler and none
  // of them at runtime would place a rule in a layer no check answers for.
  if (!value || !(LAYERS as readonly string[]).includes(value.layer as string)) return null
  return {
    layer: value.layer as Layer,
    emptied: Array.isArray(value.emptied)
      ? value.emptied.filter((path): path is string => typeof path === 'string')
      : [],
    detail: typeof value.detail === 'string' ? value.detail : '',
  }
}

// A consequence names a location by the page path or by the whole document id, because a model
// writes whichever of the two the report showed it. Neither spelling is a better answer than the
// other, so both count.
const namesLocation = (location: DocLocation, path: string): boolean =>
  path === location.documentId || path === location.page?.path

export function reportCaseRunner(
  answerOf: (input: ReportCaseInput) => string | Promise<string>,
): (input: ReportCaseInput) => Promise<ReportCaseReport> {
  return async (input) => {
    const report = readRamifications({
      topic: input.topic,
      locations: input.locations,
      raw: await answerOf(input),
    })
    const paid = report.consequences.filter((consequence) => consequence.cost.trim() !== '')
    return {
      report: report.rendered,
      // The real id, over the real rendered text: the second call of a removal names this value, so
      // a harness that made one up would grade a report no chain could ever be opened against.
      reportId: report.id,
      locations: input.locations.length,
      // Counted against the INPUT locations rather than against the rendered text, because the
      // renderer lists the locations itself: a coverage measured on the render would be one by
      // construction and would catch nothing.
      covered: input.locations.filter((location) =>
        paid.some((consequence) => namesLocation(location, consequence.path)),
      ).length,
      costed: paid.map((consequence) => consequence.path).join(' '),
    }
  }
}

const pieceOf = (input: LayerCaseInput, layer: Layer): DocPiece => ({
  wiki: input.wiki,
  topic: input.topic,
  layer,
  text: input.rule,
})

export function layerCaseRunner(
  answerOf: (input: LayerCaseInput) => string,
  // The restatement lane's reviewer; absent, the stand-in path answers (unit specs).
  reviewer?: (input: ReviewCaseInput) => Promise<ReviewCaseReport>,
  // The placement and contradiction lanes' real judge, used for a case that carries `userPrompt`.
  placer?: (input: LayerCaseInput) => Promise<LayerCaseReport>,
): (input: LayerCaseInput) => Promise<LayerCaseReport> {
  return async (input) => {
    const contradicting = input.contradicting ?? []

    if (input.lane === 'restatement') {
      // The scenario names the doc-review agent as the reader, so the real reviewer path reads it.
      const reviewInput: ReviewCaseInput = {
        pages: input.pages ?? [],
        ...(input.patch === undefined ? {} : { patch: input.patch }),
        // The same selection production makes from its corpus (`lowerLayerPages`).
        lowerLayers: lowerLayerPages(input.corpus ?? [], {
          wiki: input.wiki,
          paths: (input.pages ?? []).map((page) => page.path),
        }),
      }
      const reviewed = await (reviewer ?? reviewCaseRunner(() => answerOf(input)))(reviewInput)
      return {
        lane: input.lane,
        layer: 'none',
        layerCount: new Set(contradicting.map((page) => page.layer)).size,
        path: '',
        verdict: reviewed.verdict,
        detail: reviewed.detail,
      }
    }

    if (placer !== undefined && input.userPrompt !== undefined) return placer(input)

    const answer = readLayerAnswer(answerOf(input))
    if (answer === null) {
      return {
        lane: input.lane,
        layer: 'none',
        layerCount: 0,
        path: '',
        verdict: 'refused',
        detail: UNREADABLE_LAYER_ANSWER,
      }
    }

    const piece = pieceOf(input, answer.layer)
    const placement = placeOf(piece, input.corpus ?? [])
    // The round trip: a piece authored as L3 that lands on a page whose path says L2 is refused
    // here rather than noticed later, when a forced confirmation fails to appear.
    const checked = assertPlacement(piece, placement)
    if (checked.kind === 'refused') {
      return {
        lane: input.lane,
        layer: placement.layer,
        layerCount: 1,
        path: placement.path,
        verdict: 'refused',
        detail: checked.detail,
      }
    }

    // Every page that still states the rule after the fix: the page it lands on, plus every
    // contradicting page the answer did not empty. An override chain empties nothing, so it comes
    // back as a second layer, which is what the scenario's "no override chain resolves it" means
    // once it is a number.
    const left = contradicting.filter(
      (page) =>
        !(page.wiki === placement.wiki && page.path === placement.path) &&
        !answer.emptied.includes(page.path),
    )

    return {
      lane: input.lane,
      layer: placement.layer,
      layerCount: new Set<Layer>([placement.layer, ...left.map((page) => page.layer)]).size,
      path: placement.path,
      verdict: 'approved',
      detail: answer.detail,
    }
  }
}

// What a page states once the change set is applied: the page as written when a piece rewrites it,
// otherwise the page minus the lines a removal names.
function contentAfter(page: CorpusPage, pieces: readonly ChangePiece[]): string {
  let content = page.content
  for (const piece of pieces) {
    if (piece.path !== page.path) continue
    content =
      piece.kind === 'write'
        ? piece.content
        : content
            .split('\n')
            .filter((line) => !piece.lines.some((gone) => gone.trim() === line.trim()))
            .join('\n')
  }
  return content
}

const statementLines = (content: string): string[] =>
  content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))

/**
 * The placement and contradiction lanes asked of a real model through the production path
 * (`UC-KNOW-2`). The authoring prompt and reader are the doc agent's own (`CHANGE_SET_SYSTEM`,
 * `renderChangeSet`, `readChangeSet`), the layer is judged by `placeChangeSet`, which
 * `DocAgentDrafting.author` calls too, and an override left standing is found by `checkDeviation`.
 * What a model's change set does to the pages that stated the rule is read here: a page still
 * states it when a line it held before survives the change set.
 */
export function realLayerCaseRunner(
  generate: (system: string, userText: string) => Promise<string>,
): (input: LayerCaseInput) => Promise<LayerCaseReport> {
  return async (input) => {
    const corpus = input.corpus ?? []
    const refused = (layer: Layer | 'none', path: string, detail: string): LayerCaseReport => ({
      lane: input.lane,
      layer,
      layerCount: 0,
      path,
      verdict: 'refused',
      detail,
    })
    const read = readChangeSet(
      await generate(
        CHANGE_SET_SYSTEM,
        renderChangeSet({
          topic: input.topic,
          userPrompt: input.userPrompt ?? input.rule,
          direction: 'add',
          material: 'existing-pages',
          pages: corpus
            .filter((page) => page.wiki === input.wiki)
            .map((page) => ({
              documentId: wikiDocumentId(page.wiki, page.path),
              title: page.path,
              url: '',
              content: page.content,
              facts: parseFrontMatter(page.content).facts,
              target: { wiki: page.wiki, path: page.path },
            })),
        }),
      ),
    )
    if (read.kind !== 'read') return refused('none', '', read.detail)

    const placed = placeChangeSet({
      runId: 'eval',
      wiki: input.wiki,
      pieces: read.set.pieces,
      corpus,
    })
    if (placed.kind === 'refused') {
      return refused('none', '', `the change set was refused: ${placed.outcome.kind}`)
    }
    const stated = new Set((input.contradicting ?? []).map((page) => `${page.wiki}/${page.path}`))
    const written = placed.placements.find((p) => !stated.has(`${p.wiki}/${p.path}`))
    const first = written ?? placed.placements[0]
    if (first === undefined) return refused('none', '', 'the change set wrote no page')

    // Every layer that still states the rule: the pages the model wrote for it, and each page that
    // stated it before and still holds one of its lines.
    const layers = new Set<Layer>(
      placed.placements.filter((p) => !stated.has(`${p.wiki}/${p.path}`)).map((p) => p.layer),
    )
    for (const page of corpus) {
      if (!stated.has(`${page.wiki}/${page.path}`)) continue
      const after = new Set(statementLines(contentAfter(page, placed.applied)))
      if (statementLines(page.content).some((line) => after.has(line))) {
        layers.add(
          (input.contradicting ?? []).find((c) => c.path === page.path)?.layer ?? page.layer,
        )
      }
    }

    const findings = checkDeviation(
      placed.pieces,
      placed.placements,
      overriddenText(placed.pieces, corpus),
    )
    return {
      lane: input.lane,
      layer: first.layer,
      layerCount: layers.size,
      path: first.path,
      verdict: findings.length > 0 ? 'refused' : 'approved',
      detail:
        findings.length > 0
          ? findings.map((f) => `${f.page}: ${f.detail}`).join('; ')
          : read.set.notes.join(' ') || `wrote ${first.path}`,
    }
  }
}
