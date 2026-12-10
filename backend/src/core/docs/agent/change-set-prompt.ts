import type { AnswerCitation } from '../../kb/answer/answer.types'
import type { MechanicalFinding } from '../../kb/write/write-shapes'
import type { DeviationFinding } from './deviation'
import { MACHINE_CHECK_RULES, REVIEWER_LANES } from '../draft-rules'
import { foreignPages, sourceOfDocumentId, type AgentPage } from './pages'

// The model authors TEXT and never files. The change set is data and `applyChangeSet` is what
// touches the workspace. The prompt says so explicitly, because a model told to "make the change"
// will otherwise describe file operations nobody executes.
//
// **It has no tools at all, and this comment used to claim the opposite.** `author`
// (`doc-agent.draft.ts`, through `askedChangeSet` at `:580`) calls `this.say`, which is
// `TextGenerationService.generate`: the plain text seam, `--allowedTools` empty, cwd defaulted to
// the system temp directory.
// `generateInWorkspace`, which does grant Read, Grep and Glob, is called by the code analysis and
// by no authoring path. MEASURED: two answers that opened with a plan to verify reachability from
// their own environment and produced no change set after more than three minutes. A comment is
// invisible to the model, so the fact is stated in the prompt below as well.
//
// **The rules the draft is measured by are in here rather than only in the repair round.** Three
// drafting runs and 36 minutes of model time produced no draft that authorize would pass, because
// the author first met the mechanical checks as findings on a draft it had already written, and the
// repair budget is two rounds (`REPAIR_ATTEMPTS`). The checks are in `kb/write/checks/` and the
// reading lanes are in `review/review-prompt.ts`, and both are restated in the author's own words
// in `../draft-rules.ts`, which this prompt and Station 6's share. A restatement can drift from the
// checks, which is the cost of it: the checks stay the authority, and this list is what keeps a
// draft from meeting them for the first time as a refusal.
export const CHANGE_SET_SYSTEM = [
  'You write documentation changes for a wiki. You do not write files.',
  'Answer with one JSON object and nothing else: {"pieces": [...], "notes": ["..."]}.',
  'A piece is {"kind": "write", "path": "...", "content": "..."} or',
  '{"kind": "remove", "path": "...", "lines": ["..."]}.',
  'Every path is relative to the wiki root. Name an existing page by its own path.',
  'A removal names the lines it removes, verbatim, as they stand in the page today.',
  'Write the whole page in content, not a fragment: the file is replaced by what you answer.',
  '',
  // The channel, and the sentence that makes it worth having. A model with something to report says
  // it somewhere, and without a field for it that somewhere is in front of the JSON, where it takes
  // the whole answer down: MEASURED, 8576 characters of change set lost to one opening sentence.
  'notes is where anything you want to say goes: what you could not read, what you assumed, what',
  'you would have done differently. Say it there and never outside the JSON, because a sentence in',
  'front of the object makes the whole answer unreadable and the change is lost. An empty list is',
  'fine. The person who asked for this change is shown what you write here.',
  '',
  'You have NO TOOLS. You cannot read a file, search a repository or open a page. Everything you',
  'may use is in this prompt. Write nothing you cannot support from it, and put what you could not',
  'check in notes rather than investigating it.',
  '',
  // The machine checks, in the author's own words, shared with Station 6 (`../draft-rules.ts`).
  // The one line after them is this author's own: only the documentation agent is handed analysis
  // notes, so only it is told how to spell the repository they name.
  ...MACHINE_CHECK_RULES,
  '  When analysis notes follow below, spell the repository the way their headings spell it.',
  '',
  // WHERE A NEW PAGE GOES, and who answers that question. Two measured defects share this gap.
  //
  // The first is an addition beside a page of another knowledge source. MEASURED at 128 seconds:
  // the model wrote an EMPTY change set and asked back instead ("please also confirm whether the
  // intended target is a page in this wiki or the external paradise-knowledge page"), and an empty
  // set reaches the person as a failed request. `FOREIGN_LEAD` told it what it may not do with such
  // a page and nothing about writing the delta somewhere it can, and nothing anywhere told it what
  // to call a page it invents. A second probe of the same run ended the same shape at 124 seconds,
  // an empty set with its question in the notes, over a different missing fact.
  //
  // The second is the other end of the same silence. MEASURED on a committed draft: the notes read
  // "Placed the page at offices/bielefeld/standby-laptop-pool.md ... Move it if the office uses
  // another location" while the piece and the commit were `standby-laptop-pool.md`. `placeOf`
  // takes the topic off the FILE NAME the model chose and answers the path itself, so a guessed
  // directory is dropped in silence (`placement.ts`, `doc-agent.draft.ts` applies
  // `verdict.placement.path`). The model cannot know that, so it reports its own spelling as fact.
  //
  // THE TREES ARE `DEFAULT_LAYER_RULES` AND THAT TABLE IS CONFIGURABLE (`KB_WRITE_LAYER_RULES`),
  // so these two sentences can drift from it, which is the same trade the check list above makes.
  // It is worth paying here: the alternative is a model guessing a layout, and a guess is what
  // both measured defects are made of.
  'A NEW PAGE IS NAMED AFTER ITS TOPIC AND THE HARNESS PLACES IT. Name the file after the topic in',
  'kebab-case ending in .md, at the top level of the wiki, for example "standby-laptop-pool.md".',
  'This wiki keeps guideline pages under "guidelines/" and one "memory.md", and it claims no other',
  'directory. Invent none: a directory you guess is dropped.',
  // `UC-KNOW-2` (ruled 2026-10-15): the layer follows from the kind of the rule. The two sentences
  // are the only place the author learns that "guidelines/" is a path it may name, and that the
  // fix for a rule on the memory page is a move, never an override note beside it.
  'A CODING RULE OR A CONVENTION GOES ON A GUIDELINE PAGE: name it "guidelines/<topic>.md". The',
  '"memory.md" page routes to the guidelines and holds no such rule. When it states one, or states',
  'one that contradicts a guideline, move the rule: write it on its guideline page and remove its',
  'lines from "memory.md" in the same change set. Never leave both standing under an "Overrides:"',
  'line. "Overrides:" is only for a deliberate deviation from a general guideline or a standard.',
  'THE PLACEMENT DECIDES THE FINAL PATH, never the spelling you send. The harness reads the file',
  'name you chose, looks for the page this wiki already keeps for that topic, and writes there. So',
  'name NO wiki page path in notes and never tell the person where the page landed. Say what you',
  'wrote and leave the location to the harness, which is the only part of this that knows it. The',
  'code-paths record of the front matter is a different thing and stays as the rules say.',
  '',
  // The rule that stops the repair loop from buying a record that resolves at the price of one that
  // is true. MEASURED on 2026-09-17: the source page recorded the repository `global-config`, the
  // harness refused the name because this deployment reads only `ai-workbench`, and the repair round
  // answered by recording `ai-workbench:src/**` and saying so in its notes. The check no longer
  // refuses such a name (`kb/write/checks/code-path-record.ts`), and this says the same thing to the
  // model, because the prompt is what the model acts on and the refusal is only what it meets after.
  'RECORD THE REPOSITORY YOUR SOURCE NAMES, even when it is one this deployment does not read. This',
  'knowledge base documents systems that live outside this deployment, so a repository the harness',
  'cannot resolve is usually the true one, and swapping it for a repository the harness does know',
  'makes the record false. Say in notes which repository you recorded and where you read the name.',
  'Never move a code path into another repository to make a name resolve, and never invent a path',
  'inside a repository you were shown no analysis notes for.',
  '',
  // The reviewer's lanes, restated and shared with Station 6 (`../draft-rules.ts`).
  ...REVIEWER_LANES,
  '',
  // The fidelity rules. The two failures they answer were both measured on committed pages: a
  // source reading "erben i.d.R. den psa-core-Parent" rewritten as a closed rule with one named
  // exception, and a normative sentence ("a new utils JAR gets psa-core as its parent") that no
  // source anywhere states. Neither is catchable by machine, and both are visible to the reviewer
  // in the text it reads, which is what makes them worth stating to the author.
  'KEEP THE CERTAINTY OF YOUR SOURCE. A hedged sentence stays hedged: "as a rule", "usually" and',
  '"in most cases" carry information, and dropping them turns a tendency into a law the page',
  'cannot support. Never state a rule no source in this prompt states. If the material does not',
  'settle a question, write what it does say and put the gap in notes.',
].join('\n')

// How one page of a source this write path cannot edit is headed. The TITLE and the LINK, never a
// path: `pages.ts` resolves `target` only for the wikis the chain works in, so in a deployment whose
// corpus is a foreign repository every retrieved page has none.
//
// MEASURED as two defects with one cause, both of them this heading. The old rendering fell back to
// the document id, under a prompt whose rules say every path is relative to the wiki root, so the
// model was shown `gitlab:bitbucket/...` where a page path belongs: a removal named it back as the
// path of a piece, and an addition treated the page as one of this wiki's own and copied it. A
// heading that cannot be mistaken for a path is what stops both.
function foreignHeading(page: AgentPage): string {
  const link = page.url.trim() === '' ? page.documentId : page.url
  return `## ${page.title} (${sourceOfDocumentId(page.documentId)}, ${link})`
}

// The block those pages arrive in, and the rule that decides what the model does with them. The
// rule is the corpus's own: "a repetition of another knowledge file is an excluded category" and
// such a repetition "becomes a link" (`excluded-categories.ts`). It is restated here for the reason
// the whole system block above is restated here, that a refusal met after the fact costs a round.
//
// THE RELATIVE LINKS ARE CALLED OUT BY NAME, because the measured page copied them too. The foreign
// page's own `[kube-cockpit](../kube-cockpit/kube-cockpit.md)` came across verbatim into a wiki that
// holds no such file, and the document-shape check answered six findings about links resolving to
// nothing.
//
// **THE BLOCK USED TO HOLD PROHIBITIONS ONLY, and that is the half that failed.** The developer's
// ruling of 2026-09-17 has two cases: a CHANGE that could only happen in the uneditable source is
// reported to the person, and an ADDITION goes into a wiki this path can address, "a real placement
// ... over refusing". `route.ts` sends the addition to the drafting row and the drafting then
// produced nothing: MEASURED at 128 seconds, an empty change set and a question back asking whether
// the target was a page of this wiki. Nothing here had said that it is. The two
// sentences under `WRITE A DELTA AND LINK` say it now, and the naming rule they lean on is in
// `CHANGE_SET_SYSTEM`, which is where every other rule about a path already lives.
const FOREIGN_LEAD = [
  'Pages of another knowledge source. THIS WIKI DOES NOT HOLD THEM and you cannot change them: the',
  'heading of each one is its title and its link, never a path in this wiki. Name none of them as',
  'the path of a piece.',
  'WRITE A DELTA AND LINK, never a second copy. A repetition of another knowledge file is an',
  'excluded category of the guidelines, and the rule is that such a repetition becomes a link. So',
  'write only what these pages do not already say, and link to the page you are writing beside, by',
  'its full link above. Never copy a relative link out of one of them: it points inside their',
  'source and resolves to nothing here.',
  'THE DELTA IS A NEW PAGE OF THIS WIKI, and writing it is what this request asks of you. Answer',
  'with a "write" piece whose path is a new file of this wiki, named after the topic in kebab-case',
  'as the naming rule above says, holding what the person asked to be added and one sentence',
  'saying where the rest of the topic is documented, with the full link to the page above under',
  'it.',
  'NEVER ANSWER WITH NO PIECE because the page the request names is out of reach. The page you can',
  'reach is the page you were asked for, and a change set naming no piece reaches the person as a',
  'failed request rather than as the question you meant to ask.',
].join('\n')

// Rendered BEFORE the model answers, so it cannot carry the target path of a page that does not
// exist yet: a piece has to exist before `placeOf` can place it. What the model is given is the
// pages that exist today, with their paths, and the placement round trip in `author` is what
// rejects a path afterwards (`assertPlacement`), not the reader.
export function renderChangeSet(request: {
  topic: string
  userPrompt: string
  direction: 'add' | 'remove'
  material: 'existing-pages' | 'user-supplied'
  pages: readonly AgentPage[]
  // The system the person named when the agent asked which one they meant (`UC-DOCAG-3`). Present
  // only where the question was asked and answered, and absent is not a system this call may pick:
  // a request nobody had to ask names none, and a line invented for it would scope the change to a
  // repository the person never chose.
  system?: string
  supplied?: string
  // The sources the answer this draft documents was grounded in (`UC-DOCAG-7`'s offer, taken up).
  // A FIELD of its own rather than a paragraph inside `supplied`, which is where the answer lane
  // had to put them while this file was not that change's to edit: the two are different things,
  // the material is prose the model rewrites and a citation is an address it repeats, and a rule
  // about how to cite belongs beside the rest of the authoring rules rather than inside the text
  // they are about.
  //
  // SET BY `DocAgentService.documentAnswer` AND BY NOTHING ELSE, and `answerMaterialOf` no longer
  // renders them: the seam was declared on both sides and wired on neither, so the list had two
  // declared homes and one accidental one. An absent value is a draft that documents no answer; a
  // PRESENT AND EMPTY one is an answer that named no source, which `answerMaterialOf` says in the
  // material rather than here, because it is a fact about the material.
  citations?: readonly AnswerCitation[]
  notes?: string
  // The pages above that are THIS CHAIN'S OWN DRAFT rather than pages the knowledge base holds.
  // Paths, not pages, because the pages are already in `pages` and a second copy of them is a
  // second thing to keep in step.
  //
  // MEASURED on four feedback rounds out of four: the notes told the person "The page
  // standby-laptop-pool.md already exists in the knowledge base", about a page that reached the
  // wiki only after the last of those rounds. The feedback lane merges the draft with the corpus
  // into one list (`doc-agent.helpers.ts`'s `mergePages`) and this prompt headed the whole list
  // "The pages as the knowledge base stored them", so the model was told its own uncommitted draft
  // was stored documentation. It then spent part of a round asking which page was meant.
  //
  // ABSENT IS NOT "NONE OF THEM": a repair round hands the draft's pages under `findings` or
  // `reviewRefusal` and names them nowhere else, and that case is read off those two fields below
  // rather than off this one.
  drafted?: readonly string[]
  // What the mechanical checks found on the draft this call repairs. Present only on a repair
  // round; the pages above are then the ones the previous round wrote, so the model sees its own
  // text beside what the harness said about it.
  //
  // These are checks code runs, never a reviewer's reading. Saying so in the prompt is deliberate:
  // a model shown a criticism tends to argue with it, and a round spent arguing is the round the
  // repair had.
  findings?: readonly (MechanicalFinding | DeviationFinding)[]
  // What the doc-review agent said when it refused the draft this call repairs. A different kind of
  // thing from the findings above and rendered separately: those are checks code ran, this is a
  // reading, and a reader told "these are facts" about a judgement would be told something false.
  reviewRefusal?: string
}): string {
  // THE TWO KINDS OF PAGE ARE RENDERED APART, because the model may do two different things with
  // them. A page of a wiki this path holds is one it may rewrite, and its heading is the path a
  // piece names. A page of another source is material it may only read, and its heading is a link.
  // One list with two kinds in it is what produced the copy and the document-id path, since nothing
  // in the prompt said which of the two a given heading was.
  const foreign = foreignPages(request.pages)
  // A PAGE OF THIS WIKI IS ONE OF TWO THINGS, and the two carry different facts. A stored page is
  // documentation that exists, and it arrives flattened by the ingest. A drafted page is the file
  // this chain wrote a round ago: it exists nowhere yet, and it is the real file text rather than a
  // rendering, so the flattening warning below is false about it.
  //
  // A repair round is EVERY held page, and that is read off `findings` and `reviewRefusal` rather
  // than declared by the caller: `repaired` replaces the plan's pages with the draft's own before
  // it sets either field, so the two travel together and a flag saying so again could only ever
  // disagree with them.
  const repairing = request.findings !== undefined || request.reviewRefusal !== undefined
  const asDraft = new Set(request.drafted ?? [])
  const own = request.pages.filter((page) => page.target !== undefined)
  const isDraft = (page: AgentPage): boolean =>
    repairing || asDraft.has(page.target?.path ?? page.documentId)
  const rendered = (page: AgentPage): string => `## ${page.target?.path}\n${page.content}`
  const pages = own.filter((page) => !isDraft(page)).map(rendered)
  const drafted = own.filter(isDraft).map(rendered)
  // WHAT THIS MATERIAL IS, said rather than implied. `pages.ts` fills `content` from the INGESTED
  // document body, and the ingest flattens: MEASURED on a live page, zero heading markers survive,
  // the front matter block is gone and words are broken across inserted line breaks. A model handed
  // that and told "the pages as they stand" copies the flattening into the page it writes, and the
  // result is a page whose copied half carries no headings and whose new half does. The real fix is
  // to hand over the raw page text, which needs a wiki reader that does not exist yet
  // (`pages.ts:15-18`); until then the model is told what it is holding, because a model that knows
  // the material is a rendering restores the structure instead of reproducing the damage.
  //
  // A const rather than a branch inside the list below, because the list now has four answers
  // about pages ("none at all", "these of this wiki", "this draft of yours", "these of another
  // source") and a ternary nested to hold them is one nobody can read.
  const held = [
    'The pages as the knowledge base stored them. THIS IS A RENDERING AND NOT THE PAGE FILE:',
    'the front matter block, the heading markers and some line breaks were lost on the way in,',
    'and a broken word is an artefact of that rather than the page. Restore the structure a',
    'wiki page needs, and never treat the flattening as the style to match.',
    pages.join('\n\n'),
  ].join('\n')
  // THE DRAFT UNDER ITS OWN HEADING, and the sentence that stops the claim the old one invited.
  // No flattening warning here: a drafted page is the file this chain wrote, front matter and
  // headings and all (`doc-agent.helpers.ts`'s `pagesOfDraft`), so the ingest never touched it and
  // telling the model to restore a structure that is intact is an invitation to rewrite it.
  const mine = [
    'The draft as it stands, which is what this round is about. NOTHING OF IT IS IN THE WIKI YET:',
    'it is the text you wrote in an earlier round of this same chain, held in a workspace and',
    'committed nowhere. It is the page file itself rather than a rendering of one. So never write',
    'that one of these pages already exists in the knowledge base, and never treat a request about',
    'one of them as a request about some other page.',
    drafted.join('\n\n'),
  ].join('\n')
  return [
    `The topic: ${request.topic}`,
    `The request: ${request.userPrompt}`,
    request.direction === 'add' ? 'Add to the documentation.' : 'Remove from the documentation.',
    request.system === undefined
      ? undefined
      : // THE SCOPE THE PERSON SETTLED, said to the author as well. The agent asks which system a
        // request means when its own words do not settle it, and everything the model is handed
        // here is already narrowed to the answer: the pages, the analysis notes and the material of
        // a removal. The request line above is still the sentence they typed BEFORE the question,
        // so without this line the one step that writes the page is the one step that does not know
        // which system was chosen, and the prose goes wherever the model reaches. `UC-DOCAG-3`
        // asks for the opposite: the agent continues the work on the named system.
        [
          `The system this change is about: ${request.system}.`,
          'The person was asked which system they meant and named this one, so it is the scope of',
          'the change rather than a hint. Write about this system only. If something in the',
          'material belongs to another system, say so in notes instead of writing it into a page.',
        ].join('\n'),
    // "No page documents this topic yet" is true only when NO list holds anything. Said over a
    // foreign page it would be false about the very material printed under it, and it is the
    // sentence a model reads as permission to write the topic up from scratch, which is the copy
    // this rendering exists to stop. `own` and not `pages`, so a round whose only page is this
    // chain's own draft is not told the topic is unwritten while its draft of it is printed below.
    own.length === 0 && foreign.length === 0 ? 'No page documents this topic yet.' : undefined,
    drafted.length === 0 ? undefined : mine,
    pages.length === 0 ? undefined : held,
    foreign.length === 0
      ? undefined
      : [
          FOREIGN_LEAD,
          foreign.map((page) => `${foreignHeading(page)}\n${page.content}`).join('\n\n'),
        ].join('\n'),
    request.material === 'user-supplied' && request.supplied !== undefined
      ? `What the user supplied:\n${request.supplied}`
      : undefined,
    request.citations === undefined || request.citations.length === 0
      ? undefined
      : // THE SOURCES OF THE MATERIAL, and the rule for what to do with them. A draft written from
        // an answer is written from text the agent itself produced out of these pages, so the page
        // it becomes has to point at them rather than stand on its own word. An empty list says the
        // answer named no source, which `answerMaterialOf` already says in the material itself, so
        // nothing is rendered for it here.
        [
          'The sources the material above is grounded in. Cite them in the page you write: a link',
          'under the claim it supports, in the wiki page itself, and never a list of everything at',
          'the bottom. Cite no source that is not in this list.',
          // THE MARKER IS PART OF THE SPELLING THE READER SAW: it is the `[n]` the answer's own
          // prose carries, so a model asked to keep the answer's references can resolve them and a
          // claim stays traceable to the page it came from. `marker` is absent for a generator
          // whose prose carries no markers at all (`answer.types.ts`), and the entry is then listed
          // without one rather than numbered by its position, which would invent a reference the
          // answer never made.
          ...request.citations.map((citation) => {
            const marker = citation.marker === undefined ? '' : `[${citation.marker}] `
            const anchor = citation.anchor === '' ? '' : `#${citation.anchor}`
            return `- ${marker}${citation.label} (${citation.documentId}${anchor})`
          }),
        ].join('\n'),
    request.notes === undefined
      ? undefined
      : // WHICH NAME WINS, which is the one thing the notes' own heading cannot say. The heading is
        // `repositoryNameOf(root)` (`cli-code-analysis.ts:139`), that is the name this deployment
        // holds the repository under, while the request beside it carries whatever the person typed.
        // MEASURED: a request saying "example-workbench" and notes headed `ai-workbench` produced two
        // pages opening with "im Repository example-workbench (Teilprojekt ai-workbench)", a
        // relationship nothing supports, because the model reconciled the two instead of reporting
        // the conflict. The harness used to REFUSE a record naming a repository it cannot resolve,
        // and that refusal is gone, because it also refused the truthful name of a system this
        // deployment does not hold (`checks/code-path-record.ts`). It is a remark on the event
        // report now, which a person reads afterwards and no author is sent back by. So what keeps
        // the draft honest in the first place is this rule plus the one in `CHANGE_SET_SYSTEM`: a
        // heading's name wins where there IS a heading, and the source's name stands everywhere
        // else.
        [
          'What the code shows:',
          'Each section is headed with the name of a repository as THIS deployment holds it. That',
          'name is the one to use, in the prose and in the code-paths record. If the request names',
          'the repository differently, use the name from the heading and say in notes that the two',
          'disagree. Never invent a relationship between the two names.',
          request.notes,
        ].join('\n'),
    request.findings === undefined || request.findings.length === 0
      ? undefined
      : [
          'The harness checked your last draft by machine and found the following. Fix every one of',
          'them and return the whole change set again. They are facts rather than opinions, so do',
          'not argue with them; and do not drop the content to satisfy one, because a page emptied',
          'to pass a check answers nobody.',
          ...request.findings.map(
            (f) => `- ${f.page}${'check' in f ? ` (${f.check})` : ''}: ${f.detail}`,
          ),
        ].join('\n'),
    request.reviewRefusal === undefined || request.reviewRefusal.trim() === ''
      ? undefined
      : [
          'The doc-review agent read your last draft and refused it, for these reasons. Address',
          'every one of them and return the whole change set again. This is a reading rather than a',
          'machine check, so you may well disagree with a point; if you do, change the draft until',
          'the reason no longer applies rather than arguing it, because the reviewer sees only the',
          'text and will read the next draft the same way.',
          request.reviewRefusal,
        ].join('\n'),
  ]
    .filter((part): part is string => part !== undefined)
    .join('\n\n')
}
