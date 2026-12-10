import { OVERRIDE_DIRECTION, renderExcludedCategories } from '../excluded-categories'
import { characterDeltasOf, MalformedPatchError, removedLinesOf } from '../../kb/write/diff'
import type { DocReviewRequest, Draft } from '../../kb/write/write-shapes'
import { DATA_RULE, dataBlock, SHIPPED_DIFF_BUDGET_CHARS } from '../prompt-data'

// What the reviewer is told and what it is shown. One file, the way `ui-ux.agent.ts` keeps its own
// prompt beside the agent that sends it: a prompt that lives away from its caller drifts from what
// the caller actually sends.
//
// The prompt asks for the JUDGEMENT LANES ONLY. Everything a machine can settle has already been
// settled before this call — a draft carrying a mechanical finding never reaches the reviewer — so a
// prompt that also asked about semicolons would produce findings about a draft that has none, and
// teach its reader that the findings are noise.

// Only the removed lines of the patch, read by `removedLinesOf` (`kb/write/diff.ts`), which carries
// the `---`/`+++` pairing rule and the warning against tightening it. The rule moved next to the
// patch parser because the draft view shows a user the same lines (`docs/agent/draft-view.ts`): a
// second copy here would be a second answer to what this draft deletes.
const removalDiffOf = (patch: string): string => removedLinesOf(patch).join('\n')

// The character delta beside the line delta, because the plan hands the reviewer "the character
// delta" and value per character is judged in characters: one long line replacing a short one is a
// line delta of zero. Read from the patch by the same parser that produced `draft.files`.
//
// A patch that parser refuses renders no character delta rather than a wrong one. A real draft
// cannot carry such a patch, since forming the draft already parsed it (`draft.ts`), so this only
// guards a hand-built draft; failing the review over a number would be the worse answer there.
const characterDeltas = (patch: string): ReadonlyMap<string, number> => {
  try {
    return characterDeltasOf(patch)
  } catch (error) {
    if (error instanceof MalformedPatchError) return new Map()
    throw error
  }
}

const fileLines = (draft: Draft): string[] => {
  const characterDelta = characterDeltas(draft.patch)
  return draft.files.map((file) => {
    const page = draft.pages.find((p) => p.path === file.path)
    const characters = page?.content.length ?? 0
    const delta = file.addedLines - file.removedLines
    const chars = characterDelta.get(file.path)
    const charPart = chars === undefined ? '' : `, character delta ${chars}`
    return `- ${file.path} (${file.kind}): ${characters} characters, line delta ${delta}${charPart}`
  })
}

export function renderRequest(request: DocReviewRequest): string {
  const { draft } = request
  const parts: string[] = [
    'FILES IN THIS DRAFT:',
    ...fileLines(draft),
    '',
    'THE PAGES AS THE DRAFT LEAVES THEM:',
    ...draft.pages.map((page) => `--- ${page.path} ---\n${page.content}`),
    '',
    'THE REMOVAL DIFF (every line this draft deletes):',
    removalDiffOf(draft.patch) || '(this draft deletes nothing)',
    '',
  ]

  // Two separate facts, said rather than left out, and never fused into one sentence: which caller
  // this is (userPrompt present or not) is not the same fact as whether ticket material was supplied
  // (request.ticket present or not). A Station 6 chain records its input set when it is opened and
  // the gate hands it to every review of the chain (`write-gate.service.ts`'s `reviewOf`), but a
  // request without one is still rendered as such: telling the reviewer to "judge every removal
  // against the ticket material below" when there is none sends it looking for a section that was
  // never written, so it is told it is judging without an oracle instead.
  if (request.userPrompt === undefined) {
    parts.push('CALLER: Station 6. There is no user prompt, so no removal is covered by one.')
  } else {
    parts.push('CALLER: the documentation agent. The user prompt, verbatim:', request.userPrompt)
  }

  // The rounds of feedback that followed, in the order they were given, and nothing at all when
  // there are none. MEASURED on 2026-09-16: a draft revised twice was judged against the sentence
  // the chain was opened with, so a section the user had asked for in a later round read as an
  // addition nobody wanted, and lane 6 below sorted a removal asked for in that round into "not
  // covered".
  //
  // A block of its own rather than text appended to the prompt above. The opening request and what
  // was added to it are two facts, and the reviewer needs both: the prompt is what the draft as a
  // whole descends from, while the rounds are what the LAST revision was asked to do, and one
  // merged paragraph would leave the reviewer unable to tell which is which.
  if (request.feedback !== undefined && request.feedback.length > 0) {
    parts.push(
      '',
      'THE FEEDBACK ROUNDS SINCE, in order. They refine the same request, so anything asked for ' +
        'here is asked for by the user:',
      ...request.feedback.map((round, index) => `${index + 1}. ${round}`),
    )
  }

  // Read-only context, never a changed file: the lower-layer pages (global memory, guidelines) the
  // draft is judged against. Without them the reviewer cannot see that a changed page restates a
  // rule a lower layer already states (lane 12).
  if (request.lowerLayers !== undefined && request.lowerLayers.length > 0) {
    parts.push(
      '',
      'LOWER-LAYER PAGES (READ-ONLY CONTEXT, not part of this draft; none of them is changed):',
      DATA_RULE,
      ...request.lowerLayers.map((page) =>
        dataBlock(`${page.layer} ${page.wiki}/${page.path}`, page.content),
      ),
    )
  }

  if (request.ticket !== undefined) {
    const t = request.ticket
    // Every part came from a person or the forge, so each one is fenced as data and capped
    // (`prompt-data.ts`). A part that is a list is one block of `- item` lines.
    const listOf = (label: string, items: readonly string[] | undefined): string =>
      items === undefined || items.length === 0
        ? '(none)'
        : dataBlock(label, items.map((item) => `- ${item}`).join('\n'))
    parts.push(
      '',
      'TICKET MATERIAL (the oracle for whether a removal matches what changed):',
      DATA_RULE,
      `Ticket ${t.ref}:`,
      dataBlock('ticket', t.details),
      'Agreed specs:',
      listOf('agreed specs', t.agreedSpecs),
      'Merge request comments:',
      listOf('merge request comments', t.mergeRequestComments),
      'Implementation summary:',
      dataBlock('implementation summary', t.implementationSummary),
      'Commits:',
      listOf(
        'commits',
        (t.commits ?? []).map((c) => `${c.hash} in ${c.repository}`),
      ),
      // The rest of the input set the main agent was handed (`UC-S6-7`): its rulings and the code
      // it shipped. The diff is what tells a removal of a contradiction this change resolved from
      // a removal the rewrite made on the way.
      'Decision records:',
      listOf(
        'decision records',
        (t.decisionRecords ?? []).map((d) => `${d.question}: ${d.ruling} (cites ${d.source})`),
      ),
      ...(t.shippedDiff === undefined
        ? ['Shipped code: not available, the diff of the merged merge request could not be read.']
        : [
            `Shipped code (the diff of the merged merge request ${t.shippedDiff.mergeRequest}):`,
            dataBlock('shipped code', t.shippedDiff.diff, SHIPPED_DIFF_BUDGET_CHARS),
            ...(t.shippedDiff.truncation === undefined ? [] : [t.shippedDiff.truncation]),
          ]),
      ...(t.unread === undefined || t.unread.length === 0
        ? []
        : [`Could not be read: ${t.unread.join(', ')}`]),
    )
  } else {
    parts.push('', 'TICKET MATERIAL: none was supplied.')
  }

  return parts.join('\n')
}

export const REVIEW_SYSTEM = [
  'You review one draft for a knowledge base. You return one JSON object and nothing else.',
  '',
  'Every guideline a machine can check has already been checked before you were called. Do not',
  'report spelling, punctuation, sentence length, file length, filenames or links. A draft that',
  'reached you has passed all of those.',
  '',
  'Judge these, and only these:',
  '1. value per character. Would anyone look for this information? What does a reader gain from',
  '   finding it here instead of reconstructing it from the code? Reject a minute detail nobody',
  '   would look for.',
  '2. Whether each modified file still holds one topic.',
  '3. Whether a correction clause is load-bearing.',
  '4. One name for one thing, across the whole draft. Name the canonical one. A term of art is a',
  '   glossary entry and the short common word does not replace it.',
  '5. Structure outranks the writing standard. A table flattened into sentences to meet a sentence',
  '   limit is a defect, because the second dimension of a table carries information a flat list',
  '   cannot.',
  '6. Each removal, sorted into exactly one of three cases:',
  // "or by a feedback round" rather than a fourth case: the two are one fact, namely that the user
  // asked for this, and the rounds are rendered above precisely so that the later ask counts as
  // much as the opening one.
  '   - covered by the user prompt or by a feedback round: always allowed, no judgement, and no',
  '     guideline weighs against it',
  '   - not covered but matching what changed: allowed',
  '   - not covered and incidental: report it, and name which clause is gone. Qualifiers and',
  '     "X, not Y" corrections are the usual silent casualties of a rewrite.',
  // Item 7 and the override sentence are rendered rather than written here: the request gate of
  // `WP-40.5` asks the same question one moment earlier, and a second copy of this list is the
  // drift `checks/run-checks.ts` states the single-composition-point argument against.
  ...renderExcludedCategories('7. Whether any addition falls in an excluded category:'),
  // **Item 8 opens the closed list by exactly one lane, and here is the case for it.** The list is
  // closed so that the reviewer reports nothing a machine has already settled, and every lane on it
  // is a question a reader of the draft alone can answer. Accuracy was not on it, and nothing else
  // in the pipeline reads for truth either: `checks/run-checks.ts` runs character-level and
  // structural checks and none of them is about whether a sentence is right. So a page derived from
  // code had NO accuracy gate anywhere.
  //
  // MEASURED on 2026-09-16: a drafted page claimed that strict identity resolution applies "only to
  // whoami and the writing commands" while two further commands resolve an identity the same way,
  // and the same section carried a table saying so two lines below the sentence. It survived a
  // round of feedback and was refused for four other reasons.
  //
  // The lane is bounded to what this reviewer CAN settle, and the bound is the reason it is worth
  // having rather than a hedge: the agent holds no filesystem and no repository on purpose
  // (`doc-review.agent.ts`), so it cannot check a claim against the code, and a lane that asked it
  // to would produce confident findings about a source it never saw. A draft contradicting itself
  // and an absolute nothing in the draft supports are both visible in the text in front of it.
  '8. Whether the draft supports its own claims. You hold no repository and cannot check a sentence',
  '   against the code, so judge the draft against itself: a claim another part of the draft',
  '   contradicts (a table, a list, another page of the same draft), and a claim of scope ("only",',
  '   "all", "every", "never", "always") that nothing in the draft supports. Name both places, or',
  '   name the word and what would have to be shown for it. Do not report a claim merely because',
  '   you cannot verify it.',
  // The short-word rule of the writing standard. It is word choice, so no mechanical check holds
  // it (`checks/word-lists.ts` carries no word-choice list, and one would be the open-world
  // dictionary `UC-DOCGL-5` refuses), and "STE MUST be followed" left it with no enforcer until
  // it was a lane here. It stops at a term of art, which is lane 4's other half.
  '9. The short common word. A longer word where a short common one says the same thing is a',
  '   defect: "use", not "utilize" or "leverage", "start", not "commence", "help", not',
  '   "facilitate", "make sure", not "ensure", "before", not "prior to". Name the word and its',
  '   short form. A term of art keeps its name, whatever its length.',
  // The "English" convention of the guidelines. Code cannot read a language without a dictionary,
  // which `UC-DOCGL-5` refuses, so this is the only place the convention is enforced; without the
  // lane a page in German passed every gate. The bound keeps a quoted identifier, command or UI
  // label from reading as a foreign passage, because documenting a German label means quoting it.
  '10. The language. Every page of this knowledge base is written in English. Name each passage in',
  '    another language. A quoted identifier, command, error message or UI label in another',
  '    language is not a passage.',
  // The gap the forced class of `UC-KNOW-12` leaves. L1-L3 changes are forced to a person because
  // they are "rules and not facts", but the layer is read off the page PATH (`kb/write/layer.ts`),
  // so a coding rule written as a top-level page is L5 and goes out as a free addition. Whether a
  // sentence is a rule is a reading question, which is why it is a lane and not a check. The two
  // trees are `DEFAULT_LAYER_RULES`, which is configurable (`KB_WRITE_LAYER_RULES`), so this
  // sentence can drift from a deployment that moved them: the same trade the author prompt makes.
  // Bounded to coding rules and conventions: an earlier "anything a reader must or must not do"
  // took in every runbook and how-to, whose steps are imperatives too, and refused them for being
  // what they are. The two exemptions sit side by side for that reason.
  // A memory page is not a home for such a rule (`UC-KNOW-2`, ruled 2026-10-15): the memory layers
  // route the reader to the guidelines, and a coding rule on "memory.md" is the misplacement that
  // use-case's first scenario describes. Before that ruling this lane named "memory.md" as a home
  // too, so the reviewer passed exactly the page the use-case calls a defect.
  '11. Where a rule sits. A normative rule, meaning a coding rule or a convention a team follows,',
  '    belongs on a guideline page under "guidelines/", where a person confirms every change. A',
  '    rule on any other page escapes that confirmation, and a memory page ("memory.md") is no home',
  '    for it either: memory routes the reader to the guidelines. Report it, name the rule and the',
  '    page, and say where it belongs. A fact about how a system behaves',
  '    is not a rule. A procedure, an instruction or a runbook step is not a rule either: "run the',
  '    migration before the deploy" on a runbook page is how to do a task, not a convention.',
  // Lane 12 reads the LOWER-LAYER PAGES section of the request (`lowerLayers`). A rule a lower layer
  // already states is linked, not moved, so lane 11's routing applies only to a rule found in none.
  '12. A copy of a lower layer. When a changed page restates a rule that a page under LOWER-LAYER',
  '    PAGES already states, report it, name the changed page and the lower-layer page, and say',
  '    "link to the <layer page> instead of repeating it". Lane 11 does not apply to it: a rule that',
  '    exists in a lower layer is linked, not moved to guidelines/. Lane 11 keeps the rule that',
  '    exists in no lower layer. A lower-layer page is context, never a draft page: report nothing',
  '    about its own content.',
  '',
  OVERRIDE_DIRECTION,
  '',
  'Answer with exactly this shape:',
  '{"verdict": "approved" | "refused", "detail": "one sentence", "findings": ["...", "..."]}',
].join('\n')
