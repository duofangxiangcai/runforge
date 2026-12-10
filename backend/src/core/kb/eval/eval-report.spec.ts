import { calibrate } from './retrieval-metrics'
import { formatReport } from './eval-report'

describe('eval-report', () => {
  it('renders a markdown report with a row per path and the calibration block', () => {
    const md = formatReport({
      generatedFor: '2026-07-17',
      ks: [1, 3, 5, 8],
      paths: [
        { path: 'fast', recall: { 1: 0.8, 3: 0.9, 5: 0.95, 8: 1 }, mrr: 0.85 },
        { path: 'agentic', recall: { 1: 0.7, 3: 0.88, 5: 0.93, 8: 0.98 }, mrr: 0.79 },
      ],
      calibration: calibrate([0.85, 0.86], [0.79, 0.8], 0.8),
      exactTerm: [{ id: 'x', query: 'element-domain', fastRank: 1, agenticRank: 4 }],
    })
    expect(md).toContain('# KB retrieval eval — 2026-07-17')
    expect(md).toContain('| fast |')
    expect(md).toContain('| agentic |')
    expect(md).toContain('Recall@1')
    expect(md).toContain('bestThreshold')
    expect(md).toContain('element-domain') // exact-term diagnostic row
    expect(md).toContain('| 1 | 4 |') // fast rank 1 vs agentic rank 4
  })

  it('renders a leg-attribution row per path', () => {
    const md = formatReport({
      generatedFor: '2026-07-17',
      ks: [1, 3],
      paths: [{ path: 'fast', recall: { 1: 0.5, 3: 0.6 }, mrr: 0.5 }],
      calibration: calibrate([0.85], [0.79], 0.8),
      exactTerm: [],
      legs: [{ path: 'fast', vector: 12, lexical: 3, both: 8, missed: 7 }],
    })
    expect(md).toContain('Leg attribution')
    expect(md).toContain('| fast | 12 | 3 | 8 | 7 |')
  })

  it('omits the leg-attribution section when no attribution was collected', () => {
    // A run against a store that does not attribute its hits should print no table at all rather than
    // a table of zeroes, which would read as "the legs found nothing".
    const md = formatReport({
      generatedFor: '2026-07-17',
      ks: [1, 3],
      paths: [{ path: 'fast', recall: { 1: 0.5, 3: 0.6 }, mrr: 0.5 }],
      calibration: calibrate([0.85], [0.79], 0.8),
      exactTerm: [],
    })
    expect(md).not.toContain('Leg attribution')
  })

  it('renders — for a null rank in the exact-term table', () => {
    const md = formatReport({
      generatedFor: '2026-07-17',
      ks: [1, 3],
      paths: [{ path: 'fast', recall: { 1: 0.5, 3: 0.6 }, mrr: 0.5 }],
      calibration: calibrate([0.85], [0.79], 0.8),
      exactTerm: [{ id: 'y', query: 'missing-token', fastRank: null, agenticRank: 2 }],
    })
    expect(md).toContain('| missing-token | — | 2 |')
  })

  it('omits the exact-term section when there are no exact-term cases', () => {
    const md = formatReport({
      generatedFor: '2026-07-17',
      ks: [1, 3],
      paths: [{ path: 'fast', recall: { 1: 0.5, 3: 0.6 }, mrr: 0.5 }],
      calibration: calibrate([0.85], [0.79], 0.8),
      exactTerm: [],
    })
    expect(md).not.toContain('Exact-term')
  })
})
