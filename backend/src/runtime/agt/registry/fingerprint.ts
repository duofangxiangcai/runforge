import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentRow, CliFamily } from '../agt.types'
import { resolveSource } from './registry-file'
import { canonicalJson } from '../../../core/util/canonical-json'
import { sha256Hex } from '../../../core/util/sha256'

// Version = sha256(canonicalJSON(fingerprint))[0..12], never written by hand (K-117, Q-014, FF-07).

export function hashFile(baseDir: string, path: string): string {
  return sha256Hex(readFileSync(resolveSource(baseDir, path)))
}

/** Hash of several files: sorted by path, so the order a row lists them in does not matter. */
export function hashFiles(baseDir: string, paths: readonly string[]): string {
  return sha256Hex(
    [...paths]
      .sort()
      .map((p) => `${p}\0${hashFile(baseDir, p)}`)
      .join('\n'),
  )
}

// The adapter and inner-loop code as the process loads it (`.js` from dist, `.ts` under ts-node).
// A missing module hashes as "absent", which changes the version rather than hiding the gap.
export function moduleHash(...names: string[]): string {
  const dir = join(__dirname, '..', 'cli')
  return sha256Hex(
    names
      .map((n) => {
        const file = ['.js', '.ts'].map((e) => join(dir, n + e)).find((f) => existsSync(f))
        return `${n}\0${file ? sha256Hex(readFileSync(file)) : 'absent'}`
      })
      .join('\n'),
  )
}

export const ADAPTER_MODULES: Record<string, string[]> = {
  'claude-code': ['claude-code.adapter', 'claude-code-model-env', 'claude-code-inner-review'],
  opencode: ['opencode.adapter', 'opencode-permission'],
  'mock-cli': ['mock-cli.adapter'],
}

export type Fingerprint = Record<string, unknown>

export interface FingerprintInput {
  row: AgentRow
  baseDir: string
  cli: CliFamily
  model?: string
  innerReviewerModel?: string
}

export function fingerprintOf({
  row,
  baseDir,
  cli,
  model,
  innerReviewerModel,
}: FingerprintInput): Fingerprint {
  if (row.kind === 'pod') {
    const t = row.tuning
    if (!t) throw new Error(`${row.id}: pod agent without tuning`)
    return {
      kind: 'pod',
      tuning: t,
      guideHash: hashFile(baseDir, t.guide),
      promptHash: hashFiles(baseDir, t.prompts ?? []),
      model: model ?? null,
      innerReviewerModel: innerReviewerModel ?? null,
      cli: { family: cli, adapterHash: moduleHash(...(ADAPTER_MODULES[cli] ?? [])) },
      innerHash: moduleHash('inner-loop'),
    }
  }
  return {
    kind: row.kind,
    sourcesHash: hashFiles(baseDir, row.sources ?? []),
    purposes: [...row.purposes].sort(),
  }
}

export function versionOf(fp: Fingerprint): { version: string; fingerprint: string } {
  const fingerprint = sha256Hex(canonicalJson(fp))
  return { version: fingerprint.slice(0, 12), fingerprint }
}
