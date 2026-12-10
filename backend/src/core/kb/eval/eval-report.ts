import type { Calibration, ScoreStats } from './retrieval-metrics'

export interface PathMetrics {
  path: string
  recall: Record<number, number>
  mrr: number
}

export interface ExactTermRow {
  id: string
  query: string
  fastRank: number | null
  agenticRank: number | null
}

// Per path, how the relevant document was reached — counted on the FIRST relevant hit, so the four
// columns partition the scored cases exactly once each. `missed` folds together "nothing relevant came
// back" and "the store attributed nothing", because from the report's point of view both mean the same
// thing: this case tells you nothing about which leg to fix.
export interface LegAttributionRow {
  path: string
  vector: number
  lexical: number
  both: number
  missed: number
}

export interface EvalReportInput {
  generatedFor: string
  ks: number[]
  paths: PathMetrics[]
  calibration: Calibration
  exactTerm: ExactTermRow[]
  legs?: LegAttributionRow[]
}

function pct(n: number): string {
  return (n * 100).toFixed(1) + '%'
}

function rank(n: number | null): string {
  return n === null ? '—' : String(n)
}

function statsRow(label: string, s: ScoreStats): string {
  const min = s.min.toFixed(4)
  const median = s.median.toFixed(4)
  const max = s.max.toFixed(4)
  return `| ${label} | ${s.count} | ${min} | ${median} | ${max} |`
}

export function formatReport(input: EvalReportInput): string {
  const { generatedFor, ks, paths, calibration: c, exactTerm, legs } = input
  const lines: string[] = []

  lines.push(
    `# KB retrieval eval — ${generatedFor}`,
    '',
    // Metrics table: one row per retrieval path.
    '## Retrieval quality',
    '',
    `| path | ${ks.map((k) => `Recall@${k}`).join(' | ')} | MRR |`,
    `|---|${ks.map(() => '---').join('|')}|---|`,
  )
  for (const p of paths) {
    const recallCells = ks.map((k) => pct(p.recall[k] ?? 0)).join(' | ')
    lines.push(`| ${p.path} | ${recallCells} | ${p.mrr.toFixed(3)} |`)
  }
  lines.push('')

  // Leg attribution: the companion to the recall table above — recall says how often the relevant doc
  // was found, this says which leg found it, and therefore which leg a change should target.
  if (legs && legs.length > 0) {
    lines.push(
      '## Leg attribution (which leg surfaced the relevant doc)',
      '',
      '| path | vector | lexical | both | missed |',
      '|---|---|---|---|---|',
    )
    for (const l of legs) {
      lines.push(`| ${l.path} | ${l.vector} | ${l.lexical} | ${l.both} | ${l.missed} |`)
    }
    lines.push('')
  }

  // Threshold calibration.
  lines.push(
    '## Threshold calibration (fast-path max cosine)',
    '',
    `| class | count | min | median | max |`,
    `|---|---|---|---|---|`,
    statsRow('on-topic', c.onTopic),
    statsRow('off-topic', c.offTopic),
    '',
  )
  const bestThreshold = c.bestThreshold.toFixed(4)
  const bestJ = c.bestJ.toFixed(3)
  lines.push(`- **bestThreshold** (max Youden J): \`${bestThreshold}\` (J=${bestJ})`)
  const onTopicPass = pct(c.current.onTopicPassRate)
  const offTopicPass = pct(c.current.offTopicPassRate)
  const currentPrefix = `- current \`${c.current.threshold}\`: on-topic pass ${onTopicPass},`
  lines.push(`${currentPrefix} off-topic pass ${offTopicPass}`, '')

  // Exact-term diagnostic: fast vs agentic rank of the relevant doc.
  if (exactTerm.length > 0) {
    lines.push(
      '## Exact-term: fast vs agentic rank of the relevant doc',
      '',
      '| query | fast rank | agentic rank |',
      '|---|---|---|',
    )
    for (const r of exactTerm) {
      lines.push(`| ${r.query} | ${rank(r.fastRank)} | ${rank(r.agenticRank)} |`)
    }
    lines.push('')
  }

  return lines.join('\n')
}
