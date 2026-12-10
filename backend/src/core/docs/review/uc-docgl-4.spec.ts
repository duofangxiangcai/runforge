import { ucScenario } from '../../testing/uc-scenario'
import { runMechanicalChecks } from '../../kb/write/checks/run-checks'
import type { CorpusPage } from '../../kb/write/write-shapes'
import { REVIEW_SYSTEM } from './review-prompt'

// `L1` on purpose: layer decides whether a page owes a code-path record (`UC-KNOW-22`), which is
// a D3 concern this suite has no business tripping. `UC-DOCGL-4` is about the five guideline
// checks alone, so the fixture sits in the one layer none of the write path's own three checks
// reach, and a finding here can only be one of the five this scenario is about.
const page = (path: string, content: string): CorpusPage => ({
  wiki: 'w',
  path,
  layer: 'L1',
  content,
})

ucScenario(
  {
    uc: 'UC-DOCGL-4',
    anchor: 'f1ba3a24',
    scenario: 'The harness runs the mechanical checks before the reviewer',
  },
  () => {
    // One page breaking one rule from each of the five guideline checks. The assertion is that the
    // harness settles all five itself, which is the scenario's four clauses in one draft.
    const drafted = [
      page('Bad_Name.md', 'The file is read by the parser; it is a seamless step.'),
      page('other.md', "It doesn't matter. The front-end calls it. The frontend answers."),
    ]
    const checks = new Set(runMechanicalChecks({ drafted, corpus: [] }).map((f) => f.check))

    expect(checks).toContain('document-shape')
    expect(checks).toContain('ste-sentence')
    expect(checks).toContain('ste-voice')
    expect(checks).toContain('banned-words')
    expect(checks).toContain('term-variants')

    // "passive voice with a known actor, nominalizations and phrasal verbs": the phrasal verb is
    // asserted on a page that breaks no other rule, because the page above already draws a
    // `ste-voice` finding from its passive and would hide a phrasal verb the check never read.
    const phrasal = runMechanicalChecks({
      drafted: [page('spin.md', 'The script spins up the database.')],
      corpus: [],
    })
    expect(phrasal.map((f) => f.check)).toEqual(['ste-voice'])
  },
)

ucScenario(
  { uc: 'UC-DOCGL-4', anchor: '02ee63c7', scenario: 'A failed mechanical check blocks the draft' },
  () => {
    const findings = runMechanicalChecks({
      drafted: [page('a.md', 'A seamless path.')],
      corpus: [],
    })
    expect(findings.length).toBeGreaterThan(0)
    // What the gate does with a non-empty list is `decideWrite`'s, and it refuses one step before
    // the review. The reviewer is never asked, so it cannot repeat the check.
    expect(findings[0].check).toBe('banned-words')
  },
)

ucScenario(
  {
    uc: 'UC-DOCGL-4',
    anchor: 'f04bf843',
    scenario: 'The doc-review agent keeps the judgement lanes',
  },
  () => {
    // A page that breaks no mechanical rule and is still a bad page: the value per character is the
    // reviewer's call and no check here has an opinion about it.
    const findings = runMechanicalChecks({
      drafted: [page('a.md', 'The build ran on a Tuesday. The log line was 41 characters long.')],
      corpus: [],
    })
    expect(findings).toEqual([])

    // The lanes the reviewer is asked for, each one a step of this scenario.
    expect(REVIEW_SYSTEM).toContain('value per character')
    expect(REVIEW_SYSTEM).toContain('correction clause is load-bearing')
    // "whether a longer word stands where the short common word says the same thing"
    expect(REVIEW_SYSTEM).toContain('The short common word')
    // "whether the draft is written in English"
    expect(REVIEW_SYSTEM).toContain('written in English')
    // "whether a coding rule or convention sits on a page outside the guideline pages"
    expect(REVIEW_SYSTEM).toContain('Where a rule sits')
    expect(REVIEW_SYSTEM).toContain('a coding rule or a convention')
    expect(REVIEW_SYSTEM).toContain('a memory page ("memory.md") is no home')
  },
)
