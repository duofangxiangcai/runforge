import { DEFAULT_LAYER_RULES, layerOf } from '../../kb/write/layer'
import type { CorpusPage } from '../../kb/write/write-shapes'
import type { DocAgentOutcome } from './agent-shapes'
import type { ChangePiece } from './change-set'
import { readOverrides } from './deviation'
import { topicOfPath, mirroredRefusal } from './doc-agent.helpers'
import { assertPlacement, placeOf, type DocPiece, type Placement } from './placement'

// The layer judgement of the authoring step, and the one place it is made (`UC-KNOW-2`). The model
// chooses a layer by the FILE it names: a path under the guideline prefix is the guideline layer,
// and `layerOf` is the one reader of that choice. This function reads every piece of an answered
// change set that way, places it, and refuses a piece whose path does not answer the layer it was
// written for. `DocAgentDrafting.author` calls it on the live answer, and the UC-KNOW-2 eval
// capability calls it on a real model's answer, so the judgement graded there is the one that runs.

export type PlacedChange =
  | { kind: 'placed'; pieces: DocPiece[]; placements: Placement[]; applied: ChangePiece[] }
  | { kind: 'refused'; outcome: DocAgentOutcome }

export function placeChangeSet(args: {
  runId: string
  wiki: string
  pieces: readonly ChangePiece[]
  corpus: readonly CorpusPage[]
}): PlacedChange {
  const { runId, wiki, corpus } = args
  const pieces: DocPiece[] = []
  const placements: Placement[] = []
  const applied: ChangePiece[] = []

  for (const piece of args.pieces) {
    if (piece.kind !== 'write') {
      // A removal names a page that exists; there is no text to place and none to check. It is
      // still an edit, so a mirrored page refuses it like a write.
      const mirrored = mirroredRefusal(runId, wiki, piece.path, corpus)
      if (mirrored !== undefined) return { kind: 'refused', outcome: mirrored }
      applied.push(piece)
      continue
    }
    // The layer is an INPUT to `placeOf` and is judged upstream, never inferred from the prompt.
    // Upstream here is the path the model chose: naming a file under the guideline prefix IS
    // choosing the guideline layer, and `layerOf` is the one reader of that choice.
    const layer = layerOf(wiki, piece.path, DEFAULT_LAYER_RULES)
    const declared = readOverrides(piece.content)[0]?.target
    const docPiece: DocPiece = {
      wiki,
      topic: topicOfPath(piece.path),
      layer,
      text: piece.content,
      ...(declared === undefined ? {} : { overrides: declared }),
    }
    const placement = placeOf(docPiece, corpus, DEFAULT_LAYER_RULES)
    const verdict = assertPlacement(docPiece, placement, DEFAULT_LAYER_RULES)
    if (verdict.kind === 'refused') {
      // Nothing downstream catches this: the forced class of `UC-KNOW-12` is derived from the
      // path, so a rule page that lands on an L5 path stops being forced and goes out free.
      return {
        kind: 'refused',
        outcome: {
          kind: 'refused-placement',
          runId,
          path: placement.path,
          authoredAs: docPiece.layer,
          pathLayer: layerOf(placement.wiki, placement.path, DEFAULT_LAYER_RULES),
        },
      }
    }
    // `UC-KNOW-7`, checked on the PLACEMENT's path, which is the page that would really be
    // written: a mirrored page is machine-owned and refreshed from its origin, so an edit here
    // would be overwritten by the next refresh or fork the copy. Nothing else in this path reads
    // `copyState`, because a mirrored page is an ordinary wiki page to every other reader.
    const mirrored = mirroredRefusal(runId, verdict.placement.wiki, verdict.placement.path, corpus)
    if (mirrored !== undefined) return { kind: 'refused', outcome: mirrored }
    pieces.push(docPiece)
    placements.push(verdict.placement)
    // The PLACEMENT's path and not the model's spelling. Where a page goes is the harness's
    // answer out of the existing structure, and a second page beside the one that already holds
    // the topic is the copy `UC-KNOW-2` calls a defect.
    applied.push({ kind: 'write', path: verdict.placement.path, content: piece.content })
  }
  return { kind: 'placed', pieces, placements, applied }
}
