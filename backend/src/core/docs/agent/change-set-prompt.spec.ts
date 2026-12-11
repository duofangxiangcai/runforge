import { CHANGE_SET_SYSTEM, renderChangeSet } from './change-set-prompt'
import type { AgentPage } from './pages'

const page: AgentPage = {
  documentId: 'wiki:workbench-demo/sampleapp/guidelines/node.md',
  title: 'Node guidelines',
  url: 'https://wiki.example/guidelines/node',
  content: 'The service logs in English.',
  target: { wiki: 'workbench-demo/sampleapp', path: 'guidelines/node.md' },
}

const request = {
  topic: 'the logging language',
  userPrompt: 'say that log strings are English',
  direction: 'add' as const,
  material: 'existing-pages' as const,
  pages: [page],
}

describe('renderChangeSet', () => {
  it('names an existing page by the path a piece would carry, not by its document id', () => {
    const rendered = renderChangeSet(request)
    // The model answers with a path, and the only path it can answer with is one it was shown.
    expect(rendered).toContain('## guidelines/node.md')
    expect(rendered).toContain('The service logs in English.')
  })

  // The system the person named when the agent asked which one they meant (`UC-DOCAG-3`). Every
  // other step of the request is narrowed to it, and this prompt was the one that still carried the
  // sentence they typed before the question, which names no system at all.
  it('names the settled system as the scope of the change', () => {
    const rendered = renderChangeSet({ ...request, system: 'sampleapp-core' })
    expect(rendered).toContain('The system this change is about: sampleapp-core.')
    expect(rendered).toContain('Write about this system only')
    expect(rendered).toContain('say so in notes')
  })

  // A request nobody had to ask names no system, and a line rendered for it would scope the change
  // to a repository the person never chose.
  it('says nothing about a system where none was settled', () => {
    const rendered = renderChangeSet(request)
    expect(rendered).not.toContain('The system this change is about')
    expect(rendered).not.toContain('Write about this system only')
  })

  it('leaves no empty section when there is no analysis and nothing was supplied', () => {
    const rendered = renderChangeSet(request)
    expect(rendered).not.toContain('What the code shows:')
    expect(rendered).not.toContain('What the user supplied:')
    // A dropped part leaves no gap behind it: a labelled but empty block reads as an answer of
    // "nothing", which is a claim the caller never made.
    expect(rendered).not.toContain('\n\n\n')
  })

  // What the pages ARE. `pages.ts` fills `content` from the ingested document body, and the ingest
  // flattens: on a live page, zero heading markers survive, the front matter block is gone and
  // words are broken across inserted line breaks. A model told "the pages as they stand" copies
  // that flattening into the page it writes.
  it('says the pages are the stored rendering rather than the page file', () => {
    const rendered = renderChangeSet(request)
    expect(rendered).toContain('THIS IS A RENDERING AND NOT THE PAGE FILE')
    expect(rendered).toContain('heading markers')
    expect(rendered).toContain('## guidelines/node.md')
  })

  // Which name wins when the request and the analysis disagree about a repository. MEASURED: a
  // request saying "example-workbench" against notes headed `ai-workbench` produced two pages opening
  // with "im Repository example-workbench (Teilprojekt ai-workbench)", a relationship nothing supports.
  it('says the repository name in the analysis heading is the one to use', () => {
    const rendered = renderChangeSet({ ...request, notes: '### ai-workbench\n\nThe rollout CLI.' })
    expect(rendered).toContain('What the code shows:')
    expect(rendered).toContain('THIS deployment holds it')
    expect(rendered).toContain('say in notes that the two')
    expect(rendered).toContain('### ai-workbench')
  })
})

describe('CHANGE_SET_SYSTEM', () => {
  it('names both piece kinds, because the reader refuses every other one', () => {
    expect(CHANGE_SET_SYSTEM).toContain('"kind": "write"')
    expect(CHANGE_SET_SYSTEM).toContain('"kind": "remove"')
  })

  // Three drafting runs and 36 minutes of model time produced no draft that authorize would pass,
  // because the rules the draft is measured by first reached the author as findings on a draft it
  // had already written, and the repair budget is two rounds. Each line below is one mechanical
  // check under `kb/write/checks/`, and the numbers are theirs (`MAX_SENTENCE_WORDS`,
  // `MAX_PAGE_CHARACTERS`). This case is what goes red when a check is added and the author is
  // still not told about it.
  it.each([
    ['the sentence limit, with its number and the unit it is counted in', ['20 words']],
    ['the three character rules', ['No semicolon', 'em dash', 'contraction']],
    ['the marketing adjectives', ['marketing adjective']],
    ['the voice rules', ['passive voice', 'nominalization', 'phrasal verb']],
    ['one spelling per term', ['One spelling for one term']],
    ['the duplicate rule', ['No sentence copied from another page']],
    ['the file conventions', ['kebab-case', '12000 characters', 'relative path']],
    [
      'the code-path record, including the state for a page that describes no code',
      ['code-paths:'],
    ],
  ])('states %s', (_case, fragments) => {
    for (const fragment of fragments) {
      expect(CHANGE_SET_SYSTEM).toContain(fragment)
    }
  })

  it('offers the declaration for a page that describes no code, which the harness accepts', () => {
    expect(CHANGE_SET_SYSTEM).toContain('code-paths: none')
  })

  // The rule that stops a repair round from buying a record that resolves at the price of one that
  // is true. MEASURED on 2026-09-17: the source recorded the repository `global-config`, the harness
  // refused the name because this deployment reads only `ai-workbench`, and the repair round
  // recorded `ai-workbench:src/**` instead. The refusal is gone from the check, and the prompt is
  // what the model acts on, so the same sentence has to stand here.
  it('tells the author to keep the repository its source names, and to say so in notes', () => {
    expect(CHANGE_SET_SYSTEM).toContain('RECORD THE REPOSITORY YOUR SOURCE NAMES')
    expect(CHANGE_SET_SYSTEM).toContain('even when it is one this deployment does not read')
    expect(CHANGE_SET_SYSTEM).toContain('Say in notes which repository you recorded')
  })

  // The other half of the same rule, and the one the check can no longer catch: moving a code path
  // into a repository the deployment HAS is the invention this whole area exists to prevent.
  it('forbids moving a code path into another repository to make a name resolve', () => {
    expect(CHANGE_SET_SYSTEM).toContain('Never move a code path into another repository')
    expect(CHANGE_SET_SYSTEM).toContain('never invent a path')
  })

  // The prompt used to say the harness refuses a repository it cannot resolve. It no longer does,
  // and a model told otherwise writes to the refusal rather than to the source.
  it('no longer claims the harness refuses a repository it does not know', () => {
    expect(CHANGE_SET_SYSTEM).not.toContain('refuses one it does')
  })

  // Two of three measured runs died on reviewer lanes rather than on a mechanical check, so the
  // lanes are in front of the author too. They are judgement and cannot be checked by machine,
  // which is exactly why a draft refused on one costs a whole round.
  it.each([
    'value per character',
    'one topic per file',
    'one name for one thing',
    'every removal',
    'excluded category',
    // The eighth lane, which reached the reviewer while this restatement still named seven: an
    // author refused on a rule it was never shown spends a whole round learning it.
    'supports its own claims',
    'the short common word',
    'written in English',
    'where a rule sits',
  ])('states the reviewer lane about %s', (lane) => {
    expect(CHANGE_SET_SYSTEM).toContain(lane)
  })

  // UC-KNOW-2: a coding rule goes to the guideline layer, and a contradiction with the memory page
  // is fixed by moving the rule rather than by an override note beside it.
  it('sends a coding rule to a guideline page and moves it off the memory page', () => {
    expect(CHANGE_SET_SYSTEM).toContain('name it "guidelines/<topic>.md"')
    expect(CHANGE_SET_SYSTEM).toContain('move the rule')
    expect(CHANGE_SET_SYSTEM).toContain('Never leave both standing under an "Overrides:"')
  })

  // The authoring call goes through the plain text seam with `--allowedTools` empty, so a model
  // that plans an investigation spends minutes and answers nothing. MEASURED twice.
  it('says the model has no tools and must write from the material it was given', () => {
    expect(CHANGE_SET_SYSTEM).toContain('NO TOOLS')
    expect(CHANGE_SET_SYSTEM).toContain('Everything you')
  })

  // A source that hedges keeps its hedge. The measured page turned "erben i.d.R. den psa-core
  // Parent" into a closed rule with one named exception and then contradicted itself three lines
  // later, and a second page stated a policy no source anywhere states.
  it('tells the author to keep the certainty of the source and to state no rule it lacks', () => {
    expect(CHANGE_SET_SYSTEM).toContain('KEEP THE CERTAINTY OF YOUR SOURCE')
    expect(CHANGE_SET_SYSTEM).toContain('Never state a rule no source in this prompt states')
  })

  // The question the model asked back instead of writing, MEASURED at 128 seconds: it had no rule
  // for what to call a page it invents, so it asked which page was meant and answered nothing.
  it('says what a new page is called and which trees this wiki claims', () => {
    expect(CHANGE_SET_SYSTEM).toContain('A NEW PAGE IS NAMED AFTER ITS TOPIC')
    expect(CHANGE_SET_SYSTEM).toContain('kebab-case ending in .md, at the top level of the wiki')
    expect(CHANGE_SET_SYSTEM).toContain('"guidelines/"')
    expect(CHANGE_SET_SYSTEM).toContain('a directory you guess is dropped')
  })

  // The other end of the same silence. MEASURED: notes reading "Placed the page at
  // offices/bielefeld/standby-laptop-pool.md ... Move it if the office uses another location" over
  // a piece and a commit both named `standby-laptop-pool.md`, because `placeOf` answers the path
  // and the notes travel to the person unreconciled.
  it('tells the author the placement decides the path and that notes claim none', () => {
    expect(CHANGE_SET_SYSTEM).toContain('THE PLACEMENT DECIDES THE FINAL PATH')
    expect(CHANGE_SET_SYSTEM).toContain('name NO wiki page path in notes')
    expect(CHANGE_SET_SYSTEM).toContain('never tell the person where the page landed')
    // The code-path record is a different record and the rule above must not read as banning it.
    expect(CHANGE_SET_SYSTEM).toContain('code-paths record of the front matter is a different')
  })
})

// A page of a source this write path cannot edit, which is what `pages.ts` answers for EVERY
// retrieved page of a deployment whose corpus is not the wiki it writes to. It carries no target,
// and the old rendering fell back to its document id under the rule that every path is relative to
// the wiki root: the model was shown `gitlab:...` where a page path belongs.
const foreign: AgentPage = {
  documentId: 'gitlab:bitbucket/PARUT/paradise-knowledge/projects/kube-cockpit/kube-cockpit',
  title: 'kube-cockpit',
  url: 'https://gitlab.invalid/PARUT/paradise-knowledge/-/blob/master/kube-cockpit.md',
  content: 'kube-cockpit runs the cluster views. See [the map](../paradise/_map.md).',
}

describe('renderChangeSet over a page this write path cannot edit', () => {
  const beside = { ...request, pages: [foreign] }

  it('heads it with its title and its link, and never with its document id as a path', () => {
    const rendered = renderChangeSet(beside)
    expect(rendered).toContain(`## kube-cockpit (gitlab, ${foreign.url})`)
    // MEASURED as two defects with one cause: a removal named the document id back as the path of a
    // piece, and an addition read the page as one of this wiki's own and copied it.
    expect(rendered).not.toContain(`## ${foreign.documentId}`)
  })

  it('tells the author to write a delta and link, which is the corpus rule for a repetition', () => {
    const rendered = renderChangeSet(beside)
    expect(rendered).toContain('THIS WIKI DOES NOT HOLD THEM')
    expect(rendered).toContain('WRITE A DELTA AND LINK')
    expect(rendered).toContain('becomes a link')
    // The relative links of the foreign page came across verbatim into a wiki holding no such file,
    // and the document-shape check answered six findings about links resolving to nothing.
    expect(rendered).toContain('Never copy a relative link out of one of them')
  })

  // The ADDITION half of the developer's ruling 2 of 2026-09-17: an addition that could sensibly
  // live somewhere else goes there, and a real placement beats a refusal. The routing sends such a
  // request to the drafting row and the drafting produced nothing, MEASURED at 128 seconds, because
  // this block held prohibitions only and the model asked back whether the target was a page of
  // this wiki. This case goes red if the answer to that question ever leaves again.
  it('says the delta is a new page of this wiki and that no piece is not an answer', () => {
    const rendered = renderChangeSet(beside)
    expect(rendered).toContain('THE DELTA IS A NEW PAGE OF THIS WIKI')
    expect(rendered).toContain('named after the topic in kebab-case')
    expect(rendered).toContain('NEVER ANSWER WITH NO PIECE')
    // The question the model asked is answered by the naming rule of the system prompt, so the two
    // halves have to reach it together.
    expect(CHANGE_SET_SYSTEM).toContain('A NEW PAGE IS NAMED AFTER ITS TOPIC')
  })

  it('does not say the topic is undocumented while printing the page that documents it', () => {
    // That sentence is the one a model reads as permission to write the topic up from scratch,
    // which is the copy this rendering exists to stop.
    expect(renderChangeSet(beside)).not.toContain('No page documents this topic yet')
  })

  it('still says it for material holding no page at all', () => {
    expect(renderChangeSet({ ...request, pages: [] })).toContain('No page documents this topic yet')
  })

  it('keeps the two kinds of page apart when the material holds both', () => {
    const rendered = renderChangeSet({ ...request, pages: [page, foreign] })
    expect(rendered).toContain('## guidelines/node.md')
    expect(rendered).toContain('## kube-cockpit (gitlab,')
    // The wiki's own pages keep their block and its rule about the flattening, and the foreign ones
    // arrive under their own: a heading whose kind is not stated is the defect being closed.
    expect(rendered).toContain('THIS IS A RENDERING AND NOT THE PAGE FILE')
    expect(rendered).toContain('WRITE A DELTA AND LINK')
  })

  it('says nothing about another source for material this path holds in full', () => {
    const rendered = renderChangeSet(request)
    expect(rendered).not.toContain('THIS WIKI DOES NOT HOLD THEM')
    expect(rendered).not.toContain('\n\n\n')
  })
})

// The chain's own draft, which the feedback lane merges into one list with the wiki corpus
// (`mergePages`). MEASURED on four feedback rounds out of four: the notes told the person "The page
// standby-laptop-pool.md already exists in the knowledge base" about a page that reached the wiki
// only after the last round, because the merged list was headed "The pages as the knowledge base
// stored them".
describe('renderChangeSet over the chain own draft', () => {
  const held: AgentPage = {
    documentId: 'wiki:workbench-demo/sampleapp/standby-laptop-pool.md',
    title: 'standby-laptop-pool.md',
    url: '',
    content: '---\ncode-paths: none\n---\n\n# Standby laptop pool',
    target: { wiki: 'workbench-demo/sampleapp', path: 'standby-laptop-pool.md' },
  }
  const round = { ...request, pages: [held, page], drafted: ['standby-laptop-pool.md'] }

  it('heads the draft apart from the corpus and says nothing of it is in the wiki', () => {
    const rendered = renderChangeSet(round)
    expect(rendered).toContain('The draft as it stands, which is what this round is about')
    expect(rendered).toContain('NOTHING OF IT IS IN THE WIKI YET')
    // The sentence the four measured rounds produced is the one this heading has to stop.
    expect(rendered).toContain('never write')
    expect(rendered).toContain('already exists in the knowledge base')
    // The corpus half keeps its own heading and its own warning.
    expect(rendered).toContain('The pages as the knowledge base stored them')
    expect(rendered).toContain('## guidelines/node.md')
  })

  it('renders the drafted page once, and under the draft heading only', () => {
    const rendered = renderChangeSet(round)
    const stored = rendered.indexOf('The pages as the knowledge base stored them')
    const own = rendered.indexOf('The draft as it stands')
    expect(own).toBeGreaterThanOrEqual(0)
    expect(own).toBeLessThan(stored)
    expect(rendered.split('## standby-laptop-pool.md')).toHaveLength(2)
    expect(rendered.indexOf('## standby-laptop-pool.md')).toBeLessThan(stored)
  })

  // A REPAIR ROUND NAMES NOTHING, because `repaired` replaces the plan's pages with the draft's own
  // before it sets `findings` or `reviewRefusal`. So a repair reads its own text under the draft
  // heading rather than under a sentence saying the knowledge base stored it, which it never did.
  it('reads every held page as the draft on a repair round', () => {
    const rendered = renderChangeSet({
      ...request,
      pages: [held],
      findings: [
        { page: 'standby-laptop-pool.md', check: 'ste-sentence' as const, detail: 'too long' },
      ],
    })
    expect(rendered).toContain('The draft as it stands')
    expect(rendered).not.toContain('The pages as the knowledge base stored them')
    // The flattening warning is false about a drafted page: it is the file this chain wrote, front
    // matter and headings and all, so telling the model to restore a structure that is intact is an
    // invitation to rewrite it.
    expect(rendered).not.toContain('THIS IS A RENDERING AND NOT THE PAGE FILE')
  })

  it('leaves the first draft of a request untouched, where no page is the chain own', () => {
    const rendered = renderChangeSet(request)
    expect(rendered).not.toContain('The draft as it stands')
    expect(rendered).toContain('The pages as the knowledge base stored them')
    expect(rendered).not.toContain('\n\n\n')
  })

  // A round whose only page is this chain's draft must not be told the topic is unwritten while its
  // own draft of that topic is printed underneath.
  it('does not call the topic undocumented while printing the draft of it', () => {
    const rendered = renderChangeSet({
      ...request,
      pages: [held],
      drafted: ['standby-laptop-pool.md'],
    })
    expect(rendered).not.toContain('No page documents this topic yet')
  })
})

describe('renderChangeSet with the citations of an answered run', () => {
  const cited = [
    {
      documentId: 'gitlab:workbench-demo/handbook/deploy',
      anchor: 'the-second-failure',
      label: 'Deploy',
    },
    {
      documentId: 'wiki:workbench-demo/sampleapp/guidelines/node.md',
      anchor: '',
      label: 'Node guidelines',
    },
  ]

  it('names each source and tells the author to cite it under the claim it supports', () => {
    const rendered = renderChangeSet({ ...request, citations: cited })
    expect(rendered).toContain(
      '- Deploy (gitlab:workbench-demo/handbook/deploy#the-second-failure)',
    )
    // An empty anchor renders no hash, so a citation naming a whole page reads as one.
    expect(rendered).toContain(
      '- Node guidelines (wiki:workbench-demo/sampleapp/guidelines/node.md)',
    )
    expect(rendered).toContain('under the claim it supports')
    expect(rendered).toContain('Cite no source that is not in this list')
  })

  it('renders no block for an answer that named no source', () => {
    expect(renderChangeSet({ ...request, citations: [] })).not.toContain('grounded in')
    expect(renderChangeSet(request)).not.toContain('grounded in')
  })

  // THE SPELLING THE READER OF THE ANSWER SAW. The answer's prose carries `[n]` markers, so the
  // author has to be handed the same numbers to cite back by. It used to be rendered by
  // `answerMaterialOf` instead, which is the second home this field took the citations away from.
  it('keeps the marker the answer numbered its source with', () => {
    const rendered = renderChangeSet({ ...request, citations: [{ ...cited[0], marker: 2 }] })
    expect(rendered).toContain(
      '- [2] Deploy (gitlab:workbench-demo/handbook/deploy#the-second-failure)',
    )
  })

  it('numbers nothing the answer did not number', () => {
    // `marker` is absent for a generator whose prose carries no `[n]` at all, and numbering by
    // position would hand the author a reference the answer never made.
    expect(renderChangeSet({ ...request, citations: cited })).not.toContain('[1]')
  })
})
