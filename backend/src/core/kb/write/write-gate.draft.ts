// The draft-production half of the write gate (`write-gate.service.ts`): everything
// `produceDraft` does once it has resolved the chain, its workspace and an already-flagged cap. It
// reads the material, assembles and checks the draft, spends the round and asks the reviewer. A
// plain function over the service's own ports and in-process state, which the service hands in;
// nothing here is a provider of its own.
import { runMechanicalChecks } from './checks/run-checks'
import { parseUnifiedDiff } from './diff'
import { assembleDraft } from './draft'
import type { ChainRecord, DraftStorePort } from './draft-store'
import { classifyDraft } from './forced-class'
import { GENERAL_WIKI, type LayerRule } from './layer'
import { comparableWikis, lowerLayerPages, type WriteCorpusPort } from './write-corpus'
import type { DocReviewPort, DraftOutcome, WriteWorkspace } from './write-shapes'
import { draftedPages, overlayDraftOnCorpus, spends } from './write-gate.helpers'
import { reviewOf } from './write-gate.review'

// What the service hands in: its ports, the feedback rounds it holds in process, the two options
// the draft reads and its clock.
interface DraftDeps {
  drafts: DraftStorePort
  corpus: WriteCorpusPort
  review: DocReviewPort
  feedbackRounds: Map<string, string[]>
  layerRules?: readonly LayerRule[]
  generalWiki?: string
  now: () => number
}

// Takes the workspace material of a chain the caller owns and turns it into the next draft. `cost`
// is `produceDraft`'s: what this draft costs the chain (see it in `write-gate.service.ts`).
export async function draftFrom(
  deps: DraftDeps,
  record: ChainRecord,
  workspace: WriteWorkspace,
  cost: 'feedback' | 'redraft' | 'none',
): Promise<DraftOutcome> {
  const material = await workspace.material()

  // Parsed here as well as inside `assembleDraft`, because the classifier needs the file list one
  // step earlier than the draft does. Two parses of one string, and they cannot disagree:
  // `parseUnifiedDiff` is pure and total, it either answers the same list twice or raises
  // `MalformedPatchError` both times. Threading the list into `assembleDraft` instead would mean
  // the draft's own file list came from its caller, which is precisely the trust `draft.ts` does
  // not extend to anybody (`draft.ts`'s `assertMaterialDescribesItself`).
  const files = parseUnifiedDiff(material.patch)

  // The layer of each drafted page, derived ONCE and handed to the checks. The classifier derives
  // its own from the diff's paths, and the two agree because they are given the SAME rule table:
  // the classifier cannot read this list, since a removed page has no content and therefore no
  // entry in it, while it very much has a layer to be forced on. One table, one answer per path;
  // two tables would let a page be L3 to the classifier and L5 to the checks.
  const drafted = draftedPages(material, deps.layerRules)

  // Everything the draft is made of except the round count and the review, which are the two
  // fields the three assemblies below differ in. Held as one object so that all of them get the
  // same material, the same class, the same checks and above all the same `createdAt`: reading
  // the clock twice would make the second draft a different one in every field but the id.
  // Read once: the duplicate check and the reviewer's lower-layer context come from this one list.
  const corpus = overlayDraftOnCorpus({
    wiki: material.wiki,
    corpus: await deps.corpus.pages(
      comparableWikis(material.wiki, deps.generalWiki ?? GENERAL_WIKI),
    ),
    files,
    drafted,
  })

  const assembled = {
    chain: record.chain,
    material,
    class: classifyDraft(material.wiki, files, deps.layerRules),
    // The corpus is read here rather than inside a check, which is what keeps all three checks
    // pure functions over material (`write-shapes.ts`'s `CorpusPage`). It is REQUIRED by
    // `CheckInput` rather than optional for the reason stated there: a caller that had not
    // loaded the corpus would get a clean result from a check that never ran.
    //
    // What it is handed is the corpus WITH THIS DIFF OVERLAID, never the store as it stands: see
    // `overlayDraftOnCorpus` for the operation that made the difference between the two a refusal
    // of the layer architecture's own remedy.
    //
    // Read for TWO WIKIS, the chain's own and the general one, because the duplicate the layer
    // architecture worries about most has its two halves in two different wikis by design: a
    // project page restating a general rule (`write-corpus.ts:comparableWikis`). The overlay is
    // applied to the chain's wiki only, which is all a diff can change, and the guard inside it
    // is what keeps a project's removal from emptying a same-named page of the general wiki.
    checks: runMechanicalChecks({
      drafted,
      corpus,
      // The chain's declared imports (`ChainRecord.imports`): without them `copy-state` cannot
      // see a first import, which at that moment declares nothing (`checks/copy-state.ts`).
      ...(record.imports === undefined ? {} : { imported: new Set(record.imports) }),
      // NO ESTATE IS HANDED OVER HERE, and the omission is the decision rather than an oversight.
      // `runMechanicalChecks` is the list that REFUSES, the only check that reads an estate is
      // the repository half of the code-path record, and that half stopped refusing on
      // 2026-09-17 (see `WriteGateOptions.codeRoots`). It accepts the field and ignores it, so
      // passing it would say a judgement was made that nothing makes. Where the estate is read
      // is `authorize`.
    }),
    // Read off the record rather than hardcoded to false, because the chain is the authority on
    // the cap and `decideAuthorization` says so too. No draft is ever STORED with the flag set by this line:
    // a chain already flagged reaches the cap below and returns there, and the only other way
    // to be flagged is a chain flagged without a draft, which the store refuses
    // (`ChainHasNoDraftError`).
    capped: record.capped,
    createdAt: new Date(deps.now()).toISOString(),
  }

  // **The material is read, parsed and assembled BEFORE a round is spent, and that order is the
  // whole of a fix rather than a preference.** The assembly is what refuses an empty patch
  // (`EmptyDraftError`), a patch the parser cannot account for (`MalformedPatchError`) and
  // material that does not describe its own diff (`DraftMaterialError`), and while the round was
  // spent first, every one of those refusals took a round and left no draft behind. The
  // commonest mistake an authoring agent makes is exactly that path, an unchanged tree, so ten
  // of them ended the request of `UC-KNOW-30` without a single draft having been produced.
  //
  // It costs nothing: `assembleDraft` is pure and total, so this is the same work the two calls
  // below do, done once more with the round count the chain holds RIGHT NOW. The draft it
  // answers is thrown away and never stored; what is kept is the fact that the material is a
  // draft at all.
  assembleDraft({ ...assembled, rounds: record.rounds, reviewRounds: 0 })

  // Then, and only for material that really is a draft: has this chain a draft already, and if
  // so, is there a round left to pay for the next one. A capped chain produces NOTHING, which is
  // `UC-KNOW-30`'s second scenario ("the harness writes no page from that draft / And the
  // flagged draft waits for the user").
  // **A redraft of a draft this gate would not write is free**, and the condition is the store's
  // own state rather than a claim the caller makes. Two states qualify and both are refusals
  // `decideWrite` already makes: a mechanical finding, which refuses one step before the review,
  // and a refused verdict. Neither is a draft anybody could act on, and the harness's own repair
  // of one would otherwise spend the rounds of `UC-KNOW-30` on a page the user never saw.
  //
  // Nothing can be gamed through it: the only way onto this path is to produce a draft that
  // cannot be written. And it is decided HERE rather than by the caller, so every writer gets the
  // rule: the documentation agent repairs what the harness said, and a second writer that did not
  // know to ask for the exemption would quietly pay for it.
  const latest = await deps.drafts.latest(record.chain)
  let rounds = record.rounds
  if (latest !== undefined && spends(cost, latest)) {
    const spent = await deps.drafts.spendRound(record.chain)
    if (spent.kind === 'capped') {
      // The flagged draft the store re-put, so the caller hands the user the draft that is
      // actually waiting for them rather than one the harness authored for the occasion.
      return { kind: 'capped', draft: spent.draft, cap: spent.cap }
    }
    // The NEW count, from the store rather than from `record`, which was read before the round was
    // spent. The draft carries the count "at submission" (`write-shapes.ts`'s `Draft.rounds`),
    // and a stale number here would put the same round count on two successive drafts.
    rounds = spent.rounds
  }

  // The draft the REVIEWER reads, assembled again with the count the round just produced. It is
  // stored never: the port takes a `Draft` (`write-shapes.ts`), so a verdict about a draft
  // cannot be produced before the draft is. Assembling is pure and total, so this and the call
  // below answer the same id from the same material, and the one this method returns is the one
  // that came out of `assembleDraft` with the verdict on it rather than a draft this service
  // spread two fields onto. The round count is what makes it a separate call from the probe
  // above: the reviewer must read the draft as it will be stored, not as it stood one round ago.
  const unreviewed = assembleDraft({ ...assembled, rounds, reviewRounds: 0 })

  // **The review runs HERE, at the end of producing the draft, and not at `authorize`.** Settled
  // with the developer on 2026-09-10, and it reverses what the plan said. The plan put this
  // package's call at authorize and gave the retry loop to `WP-40.5`, with the effect that
  // nobody read a draft before a person did: the caller was shown an unreviewed diff, and the
  // two-attempts-per-draft loop of plan decision 4 could not run at all, because at authorize a
  // second attempt would be a second reading of a draft the caller had already seen.
  //
  // The corpus puts the review at production time and says so in a scenario of its own:
  // "Given a draft that the agent changed after feedback / When the agent returns the new draft
  // / Then the doc-review agent runs again" (`UC-KNOW-11`, second scenario). `feedback`
  // delegates to this method, so a revised draft is reviewed again with a counter of its own,
  // which is that sentence.
  //
  // A refused review is NOT an error and NOT a refusal of this call: the caller receives the
  // draft with the verdict on it and can see why the review failed. What keeps that safe is the
  // gate rather than this method, and it needs nothing new: `decideWrite` refuses this very
  // draft at authorize on the verdict it carries, so a draft the reviewer rejected can be read,
  // revised and thrown away, but not written.
  const draft = assembleDraft({
    ...assembled,
    rounds,
    ...(await reviewOf(
      {
        drafts: deps.drafts,
        review: deps.review,
        feedbackRounds: deps.feedbackRounds,
        lowerLayers: lowerLayerPages(corpus, {
          wiki: material.wiki,
          paths: files.map((file) => file.path),
        }),
      },
      unreviewed,
      record,
    )),
  })
  await deps.drafts.put(draft)
  return { kind: 'drafted', draft }
}
