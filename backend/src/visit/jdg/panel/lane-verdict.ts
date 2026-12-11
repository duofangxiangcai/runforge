import { makeFinding, type Finding, type Severity } from '../../ph/sdk'
import type { LaneDecl } from '../jdg.types'
import { jsonCandidates, type RepairStage } from './verdict-json'
import { isRecord } from '../../../core/util/is-record'

// The reviewer's fixed output schema (JDG §9.4 prompt). Strict: unknown fields are dropped, nothing
// is invented (K-133). A red verdict without Findings is noVerdict, not a red.
export const LANE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['passed', 'findings'],
  properties: {
    passed: { type: 'boolean' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'category', 'title', 'detail', 'reproduction'],
        properties: {
          severity: { enum: ['blocker', 'major', 'minor'] },
          category: { type: 'string', description: 'one of the criterion ids given to you' },
          path: { type: 'string' },
          symbol: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
          question: {
            type: 'string',
            description: 'the id of an open question this finding is about, if any',
          },
          reproduction: {
            type: 'object',
            description:
              'either {"quote": "...", "path": "..."} citing the material, or {"steps": ["..."]}',
          },
        },
      },
    },
    escalate: { type: 'object', properties: { why: { type: 'string' } } },
  },
} as const

export interface LaneVerdict {
  passed: boolean
  findings: Finding[]
  questionOf: Record<string, string> // finding ref → open-question fingerprint the reviewer tied it to
  escalate?: { why: string }
}
export type LaneParse =
  | { ok: true; verdict: LaneVerdict; stage: RepairStage; enumFolded: boolean }
  | { ok: false; cause: 'unparsable' | 'red-without-findings' | 'empty' }

export type RepairKind = 'strip-fences' | 'trailing-commas' | 'enum-case'
export function repairsFromEnv(v: string | undefined): Set<RepairKind> {
  const all: RepairKind[] = ['strip-fences', 'trailing-commas', 'enum-case']
  const raw = v ?? all.join(',')
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is RepairKind => (all as string[]).includes(s)),
  )
}

const STAGE_NEEDS: Record<RepairStage, RepairKind | null> = {
  strict: null,
  extracted: 'strip-fences',
  repaired: 'trailing-commas',
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null

// One parsed candidate → a LaneVerdict, or null when it does not satisfy the schema.
function verdictOf(
  raw: unknown,
  lane: LaneDecl,
  gateId: string,
  artifact: string,
  enumCase: boolean,
): { verdict: LaneVerdict; folded: boolean } | 'red-without-findings' | null {
  if (!isRecord(raw) || typeof raw.passed !== 'boolean' || !Array.isArray(raw.findings)) return null
  const categories = new Set(lane.criteria.map((c) => c.id))
  let folded = false
  const fold = (s: string | null): string | null => {
    if (s === null || !enumCase) return s
    const l = s.toLowerCase()
    if (l !== s) folded = true
    return l
  }
  const findings: Finding[] = []
  const questionOf: Record<string, string> = {}
  for (const f of raw.findings) {
    if (!isRecord(f)) return null
    const severity = fold(str(f.severity))
    const category = categories.has(str(f.category) ?? '') ? str(f.category) : fold(str(f.category))
    const title = str(f.title)
    const detail = str(f.detail)
    if (!severity || !['blocker', 'major', 'minor'].includes(severity)) return null
    if (!category || !categories.has(category) || !title || !detail) return null
    const r = isRecord(f.reproduction) ? f.reproduction : null
    const quote = str(r?.quote)
    const rpath = str(r?.path) ?? str(f.path)
    const steps = Array.isArray(r?.steps)
      ? (r.steps as unknown[]).map(str).filter((s): s is string => !!s)
      : []
    if (!(quote && rpath) && steps.length === 0) return null // K-213: no reproduction, no Finding
    const path = str(f.path) ?? undefined
    const symbol = str(f.symbol) ?? undefined
    const finding = makeFinding({
      severity: severity as Severity,
      source: gateId,
      category,
      fault: 'author',
      reproduction:
        quote && rpath
          ? { kind: 'citation', artifact, path: rpath, quote }
          : { kind: 'steps', steps },
      title,
      detail,
      ...(path || symbol
        ? { locus: { ...(path ? { path } : {}), ...(symbol ? { symbol } : {}) } }
        : {}),
    })
    findings.push(finding)
    const q = str(f.question)
    if (q) questionOf[finding.ref] = q
  }
  const why = isRecord(raw.escalate) ? str(raw.escalate.why) : null
  if (!raw.passed && findings.length === 0 && !why) return 'red-without-findings'
  return {
    verdict: { passed: raw.passed, findings, questionOf, ...(why ? { escalate: { why } } : {}) },
    folded,
  }
}

export function parseLaneVerdict(
  text: string,
  lane: LaneDecl,
  gateId: string,
  artifact: string,
  repairs: Set<RepairKind>,
): LaneParse {
  if (text.trim() === '') return { ok: false, cause: 'empty' }
  let sawRedEmpty = false
  for (const c of jsonCandidates(text)) {
    const need = STAGE_NEEDS[c.stage]
    if (need && !repairs.has(need)) continue
    const v = verdictOf(c.value, lane, gateId, artifact, repairs.has('enum-case'))
    if (v === 'red-without-findings') {
      sawRedEmpty = true
      continue
    }
    if (v) return { ok: true, verdict: v.verdict, stage: c.stage, enumFolded: v.folded }
  }
  return { ok: false, cause: sawRedEmpty ? 'red-without-findings' : 'unparsable' }
}
