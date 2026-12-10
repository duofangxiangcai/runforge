import { ucScenario } from '../../testing/uc-scenario'
import { autoApprove } from '../review/auto-approve'
import { locationsOf } from './locations'
import { readRamifications, removalStep } from './ramifications'
import { renderRamifications } from './ramifications-prompt'
import type { AcknowledgedRemoval } from './ramifications'
import type { SearchHit } from '../../kb/kb-shape'
import type { CorpusPage, DiffFile, Draft } from '../../kb/write/write-shapes'

// The anchors in this file come from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs` and must be re-read from that command if a scenario line is ever edited.

const PROJECT_WIKI = 'workbench-demo/sampleapp'
const GENERAL_WIKI = 'workbench-demo/general-wiki'
const TOPIC = 'SEPA export'
const PROMPT = 'drop the note about the export window, it moved to the runbook'

// The page the search finds, and the copy in the general wiki that it does not. The second is the
// pair `write-corpus.ts` names: a project page and a general page carrying one rule.
const projectPage: CorpusPage = {
  wiki: PROJECT_WIKI,
  path: 'billing/sepa-export.md',
  layer: 'L5',
  content: '# SEPA export\n\nThe SEPA export runs at 02:00 and not at midnight.\n',
}

const generalPage: CorpusPage = {
  wiki: GENERAL_WIKI,
  path: 'guidelines/billing.md',
  layer: 'L3',
  content: '# Billing\n\nThe SEPA export window is a rule and not a preference.\n',
}

const hit: SearchHit = {
  title: 'SEPA export',
  source: 'wiki',
  score: 0.82,
  citation: 'wiki://workbench-demo/sampleapp/billing/sepa-export.md#sepa-export',
  snippet: 'The SEPA export runs at 02:00 and not at midnight.',
  via: {
    source: 'wiki',
    documentId: 'wiki:workbench-demo/sampleapp/billing/sepa-export.md',
    anchor: 'SEPA export',
    url: 'https://gitlab.invalid/workbench-demo/sampleapp/-/wikis/billing/sepa-export',
  },
}

const located = () => locationsOf([hit], [projectPage, generalPage], TOPIC)

const reported = () =>
  readRamifications({
    topic: TOPIC,
    locations: located(),
    raw:
      '{"consequences":[' +
      '{"path":"billing/sepa-export.md","cost":"the 02:00 rule is gone"},' +
      '{"path":"guidelines/billing.md","cost":"the guideline still states the window"}' +
      ']}',
  })

// The SAME removal reported a second time, in the words a second run would produce. Every cost says
// what the first report said and not one byte of it is the same, which is what a second model call
// really answers: a stub that repeated itself would mint one id twice and make the two calls of a
// removal look interchangeable when they are not.
const rereported = () =>
  readRamifications({
    topic: TOPIC,
    locations: located(),
    raw:
      '{"consequences":[' +
      '{"path":"billing/sepa-export.md","cost":"nothing states the 02:00 window any more"},' +
      '{"path":"guidelines/billing.md","cost":"the rule survives in the guideline"}' +
      ']}',
  })

ucScenario(
  {
    uc: 'UC-DOCAG-5',
    anchor: 'c44aa976',
    scenario: 'Every location of the information is identified first',
  },
  () => {
    // EVERY location, which is the word the scenario turns on: the ranked search returned the
    // project page, and the copy in the general wiki is found by the second pass over the
    // comparable wikis. A removal that saw only the first would leave the rule standing.
    const locations = located()
    expect(locations.map((location) => location.documentId)).toEqual([
      'wiki:workbench-demo/sampleapp/billing/sepa-export.md',
      'wiki:workbench-demo/general-wiki/guidelines/billing.md',
    ])
    expect(locations.map((location) => location.foundBy)).toEqual(['search', 'corpus'])

    // FIRST is structural rather than ordered by a spy: the locations are an INPUT of the report,
    // so there is no report that could be rendered before them, and every one of them is in front
    // of the person who decides.
    const rendered = renderRamifications({
      topic: TOPIC,
      userPrompt: PROMPT,
      locations,
      texts: [{ documentId: hit.via.documentId, content: projectPage.content }],
    })
    expect(rendered).toContain('billing/sepa-export.md')
    expect(rendered).toContain('guidelines/billing.md')
    expect(reported().rendered).toContain('guidelines/billing.md')
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-5',
    anchor: '09d15204',
    scenario: 'The ramifications report is emitted before the removal',
  },
  () => {
    const report = reported()

    // The first call returns the report and nothing else. It carries no draft and no chain, and it
    // hands out no acknowledgement, so there is nothing here a removal could be built from.
    const first = removalStep(report)
    expect(first).toEqual({ kind: 'report', report })

    // An acknowledgement naming another report is the first call again, so a caller cannot walk
    // past the report with an id it made up.
    expect(removalStep(report, '0'.repeat(64)).kind).toBe('report')

    // BEFORE is a reachability fact and not a call order. The removal draft route takes the
    // acknowledgement, `removalStep` is the only thing that mints one, and it mints one only for a
    // caller that names the sha256 over the report it was handed. ts-jest type-checks this file,
    // so the `@ts-expect-error` below fails the spec on the day a hand-built object satisfies the
    // type and the route becomes reachable without the report.
    const draftRoute = (removal: AcknowledgedRemoval): string => removal.report.id
    const second = removalStep(report, report.id)
    expect(second.kind).toBe('acknowledged')
    expect(second.kind === 'acknowledged' && draftRoute(second.removal)).toBe(report.id)

    // The report the second call weighs the acknowledgement against has to be the one the person
    // read, and that is a constraint on the CALLER of this function rather than on this function.
    // A second run over the same removal answers the same consequences in other words, the id is a
    // sha256 over the rendered report, so re-reporting mints an id nobody has ever seen: the
    // acknowledgement of the report that WAS read then fails against it, and the removal is sent
    // back to its first call forever. The two reports are equal in substance and unequal in id,
    // which is exactly what makes the stored one the only usable one.
    const again = rereported()
    expect(again.locations).toEqual(report.locations)
    expect(again.consequences.map((consequence) => consequence.path)).toEqual(
      report.consequences.map((consequence) => consequence.path),
    )
    expect(again.id).not.toBe(report.id)
    expect(removalStep(again, report.id)).toEqual({ kind: 'report', report: again })

    // @ts-expect-error an AcknowledgedRemoval carries a key only ramifications.ts can write
    draftRoute({ report })
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-5',
    anchor: '3e30dc03',
    scenario: 'A removal the user asked for still needs the report',
  },
  () => {
    // "When the doc-review agent allows that removal without a judgement": that allowance is real
    // and it is `WP-40.6`'s, so this case calls it rather than describing it. A removals-only draft
    // with a user prompt is settled by the harness and no reviewer ever reads it.
    //
    // The draft is the one the prompt above asks for: a note dropped out of a page that survives,
    // so the file is `modified` with no added line, and `classifyDraft` answers the forced class
    // below for it (`UC-KNOW-12`: every removal is forced). The class is written out as the
    // classifier would produce it so that nobody reads this fixture as a removal that is free.
    // `autoApprove` never looks at the class: its removals-only lane reads the files and the
    // prompt, which is why this draft is approved although it is forced.
    const files: DiffFile[] = [
      { path: 'billing/sepa-export.md', kind: 'modified', addedLines: 0, removedLines: 6 },
    ]
    const draft: Draft = {
      chain: 'c',
      id: 'd',
      wiki: PROJECT_WIKI,
      base: 'b',
      patch: '',
      files,
      pages: [],
      rounds: 0,
      reviewRounds: 0,
      class: {
        kind: 'forced',
        reasons: [{ kind: 'removal', path: 'billing/sepa-export.md', removes: 'text' }],
      },
      checks: [],
      capped: false,
      createdAt: '2026-09-11T00:00:00.000Z',
    }
    expect(autoApprove({ draft, userPrompt: PROMPT })).toEqual({ kind: 'approved' })

    // And that skipped review is unreachable for a removal nobody acknowledged: the first call
    // answers the report, so there is no draft for the reviewer to be skipped on. The report is
    // what stands where the review does not.
    expect(removalStep(reported()).kind).toBe('report')
  },
)
