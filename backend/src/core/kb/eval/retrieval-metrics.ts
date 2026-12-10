import type { SearchHit, SearchLeg } from '../kb-shape'

function relevant(hits: readonly SearchHit[], relevantDocIds: readonly string[]): boolean[] {
  const set = new Set(relevantDocIds)
  return hits.map((h) => set.has(h.via.documentId))
}

// 1 if any relevant doc appears in the top-k hits, else 0. Averaged over queries → Recall@k.
export function recallAtK(
  hits: readonly SearchHit[],
  relevantDocIds: readonly string[],
  k: number,
): number {
  if (relevantDocIds.length === 0) return 0
  return relevant(hits.slice(0, k), relevantDocIds).some(Boolean) ? 1 : 0
}

// 1-based rank of the first relevant hit, or null if none present.
export function firstRelevantRank(
  hits: readonly SearchHit[],
  relevantDocIds: readonly string[],
): number | null {
  const i = relevant(hits, relevantDocIds).indexOf(true)
  return i === -1 ? null : i + 1
}

// 1/rank of the first relevant hit, or 0 if none. Averaged over queries → MRR.
export function reciprocalRank(
  hits: readonly SearchHit[],
  relevantDocIds: readonly string[],
): number {
  const r = firstRelevantRank(hits, relevantDocIds)
  return r === null ? 0 : 1 / r
}

// Which retrieval leg surfaced the first relevant hit — the diagnostic that turns "Recall@8 is 77%"
// into "the vector leg carries almost everything and the lexical leg contributes nothing", which is
// what tells you which leg to work on. null covers two distinct non-answers: nothing relevant was
// retrieved at all, and the store returned no attribution (SearchHit.foundBy is optional).
export function legOfFirstRelevant(
  hits: readonly SearchHit[],
  relevantDocIds: readonly string[],
): SearchLeg | null {
  const r = firstRelevantRank(hits, relevantDocIds)
  return r === null ? null : (hits[r - 1].foundBy ?? null)
}

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length
}

export interface ScoreStats {
  count: number
  min: number
  median: number
  max: number
}

export function scoreStats(scores: readonly number[]): ScoreStats {
  if (scores.length === 0) return { count: 0, min: 0, median: 0, max: 0 }
  const s = [...scores].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const median = s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
  return { count: s.length, min: s[0], median, max: s.at(-1)! }
}

export interface Calibration {
  onTopic: ScoreStats
  offTopic: ScoreStats
  bestThreshold: number
  bestJ: number
  current: { threshold: number; onTopicPassRate: number; offTopicPassRate: number }
}

// TPR = fraction of on-topic scores >= t (correctly confident); FPR = fraction of off-topic >= t
// (wrongly confident). Youden's J = TPR - FPR; the reported bestThreshold maximizes J.
export function calibrate(
  onTopicScores: readonly number[],
  offTopicScores: readonly number[],
  current = 0.8,
): Calibration {
  const passRate = (scores: readonly number[], t: number): number =>
    scores.length === 0 ? 0 : scores.filter((s) => s >= t).length / scores.length
  const candidates = [...new Set([...onTopicScores, ...offTopicScores])].sort((a, b) => a - b)
  let bestThreshold = current
  let bestJ = -Infinity
  for (const t of candidates) {
    const j = passRate(onTopicScores, t) - passRate(offTopicScores, t)
    if (j > bestJ) {
      bestJ = j
      bestThreshold = t
    }
  }
  // When both input arrays are empty, candidates is [], loop never runs.
  // Return neutral J=0 (JSON-safe) rather than -Infinity sentinel.
  if (candidates.length === 0) {
    bestJ = 0
  }
  return {
    onTopic: scoreStats(onTopicScores),
    offTopic: scoreStats(offTopicScores),
    bestThreshold,
    bestJ,
    current: {
      threshold: current,
      onTopicPassRate: passRate(onTopicScores, current),
      offTopicPassRate: passRate(offTopicScores, current),
    },
  }
}
