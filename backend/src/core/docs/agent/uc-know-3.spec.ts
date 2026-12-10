import { ucScenario } from '../../testing/uc-scenario'
import { checkDeviation } from './deviation'
import type { DocPiece, Placement } from './placement'

// The anchors below come from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5 --stubs`
// and must be re-read from it if a scenario line of `UC-KNOW-3` is ever edited.

const PROJECT_PAGE: Placement = {
  wiki: 'sampleapp-b2c',
  path: 'guidelines/rest-endpoint-naming.md',
  layer: 'L3',
  existing: false,
}

ucScenario(
  {
    uc: 'UC-KNOW-3',
    anchor: '9fee2233',
    scenario: 'A project delta names the general guideline it overrides',
  },
  () => {
    const general = 'general-wiki/guidelines/rest-naming.md'
    const generalText =
      '# REST naming\n\nAn endpoint is named for the resource it returns, in the plural.\n'

    // "Then the page states the deviation / And the page names the general guideline it
    // overrides": both clauses on one page, and the check passes it.
    const declared: DocPiece = {
      wiki: 'sampleapp-b2c',
      topic: 'REST endpoint naming',
      layer: 'L3',
      overrides: general,
      text:
        `Overrides: ${general}\n\n` +
        'This project names an endpoint for the aggregate it belongs to, because the aggregate ' +
        'and not the resource is what a caller holds a permission on.',
    }
    expect(checkDeviation([declared], [PROJECT_PAGE], new Map([[general, generalText]]))).toEqual(
      [],
    )

    // The same delta with the declaration left out. This half is what makes the case an assertion
    // rather than a fixture: a check that never looked would pass both pages.
    const silent: DocPiece = {
      ...declared,
      text: 'This project names an endpoint for the aggregate it belongs to.',
    }
    const [missing] = checkDeviation([silent], [PROJECT_PAGE], new Map([[general, generalText]]))
    expect(missing.page).toBe('guidelines/rest-endpoint-naming.md')
    expect(missing.detail).toContain(general)
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-3',
    anchor: '2327a66e',
    scenario: 'A house rule that diverges from an engineering standard names the standard',
  },
  () => {
    // The standard lives OUTSIDE this repository and no reader in this backend can see it, so
    // `overriddenText` holds no entry for it. "The page names the standard it overrides" is
    // asserted in full below. "And the page carries the divergent rule only" is asserted as a
    // STRUCTURAL property of the drafted page: it names one standard and its body is a rule of its
    // own rather than a pointer. That proves less than the clause says, and the plan states it in
    // the task text rather than leaving a reader to infer it from a green run.
    const standard = 'engineering-standards/coding-style/node.md'
    const page: Placement = {
      wiki: 'sampleapp-b2c',
      path: 'guidelines/error-messages.md',
      layer: 'L3',
      existing: false,
    }
    const houseRule: DocPiece = {
      wiki: 'sampleapp-b2c',
      topic: 'Error messages',
      layer: 'L3',
      overrides: standard,
      text:
        `Overrides: ${standard}\n\n` +
        'An error message in this project names the setting the reader has to change.',
    }
    expect(checkDeviation([houseRule], [page], new Map())).toEqual([])

    const unnamed: DocPiece = {
      ...houseRule,
      text: 'An error message in this project names the setting the reader has to change.',
    }
    expect(checkDeviation([unnamed], [page], new Map())[0].detail).toContain(standard)

    // The structural half: a page that names the standard and carries nothing of its own is not a
    // divergent rule, it is a pointer, and it is refused.
    const pointer: DocPiece = { ...houseRule, text: `Overrides: ${standard}\n` }
    const [finding] = checkDeviation([pointer], [page], new Map())
    expect(finding.detail).toContain('states no rule of its own')
  },
)
