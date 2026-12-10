import { createHash } from 'node:crypto'
import {
  NO_COST_NAMED_CONSEQUENCE,
  UNREADABLE_COST_CONSEQUENCE,
  readRamifications,
  removalStep,
} from './ramifications'
import type { AcknowledgedRemoval } from './ramifications'
import type { DocLocation } from './locations'

const wikiPage: DocLocation = {
  documentId: 'wiki:workbench-demo/sampleapp/billing/sepa-export.md',
  title: 'SEPA export',
  page: { wiki: 'workbench-demo/sampleapp', path: 'billing/sepa-export.md', layer: 'L5' },
  foundBy: 'search',
}

const generalPage: DocLocation = {
  documentId: 'wiki:workbench-demo/general-wiki/guidelines/billing.md',
  title: 'guidelines/billing.md',
  page: { wiki: 'workbench-demo/general-wiki', path: 'guidelines/billing.md', layer: 'L3' },
  foundBy: 'corpus',
}

const reportOf = (raw: string, locations: DocLocation[] = [wikiPage, generalPage]) =>
  readRamifications({ topic: 'the SEPA export window', locations, raw })

const TWO_COSTS =
  '{"consequences":[' +
  '{"path":"billing/sepa-export.md","cost":"the 02:00 rule is gone"},' +
  '{"path":"guidelines/billing.md","cost":"the guideline still points here"}' +
  ']}'

describe('readRamifications', () => {
  it('reads the consequences the model listed, each on its own location, in order', () => {
    expect(reportOf(TWO_COSTS).consequences).toEqual([
      { path: 'billing/sepa-export.md', cost: 'the 02:00 rule is gone' },
      { path: 'guidelines/billing.md', cost: 'the guideline still points here' },
    ])
  })

  it('gives the report an id that is the sha256 over the report the person reads', () => {
    const report = reportOf(TWO_COSTS)
    const expected = createHash('sha256').update(report.rendered, 'utf8').digest('hex')
    expect(report.id).toBe(expected)
  })

  it('renders every location into the report, with the layer of each wiki page', () => {
    const { rendered } = reportOf(TWO_COSTS)
    expect(rendered).toContain('wiki:workbench-demo/sampleapp/billing/sepa-export.md')
    expect(rendered).toContain('wiki:workbench-demo/general-wiki/guidelines/billing.md')
    expect(rendered).toContain('layer L3')
    expect(rendered).toContain('billing/sepa-export.md: the 02:00 rule is gone')
  })

  it('says the cost could not be read when the answer is not JSON', () => {
    expect(reportOf('Nothing much would be lost here.').consequences).toEqual([
      { path: '', cost: UNREADABLE_COST_CONSEQUENCE },
    ])
  })

  it('refuses JSON that arrived inside prose, the way the verdict reader does', () => {
    const raw = 'I found plenty. The shape you wanted is {"consequences":[]}'
    expect(reportOf(raw).consequences).toEqual([{ path: '', cost: UNREADABLE_COST_CONSEQUENCE }])
  })

  it('reads an answer that arrived in a fenced block', () => {
    const raw =
      '```json\n{"consequences":[{"path":"billing/sepa-export.md","cost":"the 02:00 rule is gone"}]}\n```'
    expect(reportOf(raw).consequences).toEqual([
      { path: 'billing/sepa-export.md', cost: 'the 02:00 rule is gone' },
    ])
  })

  it('drops an entry that names no cost, because a bare path is not a consequence', () => {
    const raw = '{"consequences":[{"path":"a.md"},{"path":"b.md","cost":"the rule is gone"}]}'
    expect(reportOf(raw).consequences).toEqual([{ path: 'b.md', cost: 'the rule is gone' }])
  })

  it('says so when the model named no consequence, which is not a removal that costs nothing', () => {
    expect(reportOf('{"consequences":[]}').consequences).toEqual([
      { path: '', cost: NO_COST_NAMED_CONSEQUENCE },
    ])
  })

  it('gives two reports different ids when the locations differ', () => {
    expect(reportOf(TWO_COSTS, [wikiPage]).id).not.toBe(
      reportOf(TWO_COSTS, [wikiPage, generalPage]).id,
    )
  })
})

describe('removalStep', () => {
  it('answers the report on a call that acknowledges nothing, and hands out no acknowledgement', () => {
    const report = reportOf(TWO_COSTS)
    const step = removalStep(report)
    expect(step).toEqual({ kind: 'report', report })
  })

  it('answers the report again when the acknowledgement names another report', () => {
    const report = reportOf(TWO_COSTS)
    expect(removalStep(report, 'f'.repeat(64)).kind).toBe('report')
  })

  it('acknowledges the removal when the call names the id of this report', () => {
    const report = reportOf(TWO_COSTS)
    const step = removalStep(report, report.id)
    expect(step.kind).toBe('acknowledged')
    expect(step.kind === 'acknowledged' && step.removal.report).toBe(report)
  })

  it('hands out an acknowledgement that nothing outside the module can build', () => {
    const report = reportOf(TWO_COSTS)
    // The shape of the route a removal draft takes, written here as the one line of it this case is
    // about. ts-jest type-checks this spec, so the `@ts-expect-error` below is an assertion and not
    // a note: if a hand-built object ever satisfies `AcknowledgedRemoval`, this file fails.
    const draftRoute = (removal: AcknowledgedRemoval): string => removal.report.id
    const step = removalStep(report, report.id)
    expect(step.kind === 'acknowledged' && draftRoute(step.removal)).toBe(report.id)

    // @ts-expect-error an AcknowledgedRemoval carries a key only ramifications.ts can write
    draftRoute({ report })
  })
})
