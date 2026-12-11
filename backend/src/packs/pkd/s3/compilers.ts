// S3 `qa` Compilers (PKD §6.2): the accepted tests with per-test refusals (K-341, F-186) and the
// visual baseline screens (K-346). Pure: the deliverable view and facts in, the Artifact out.
import { createHash } from 'node:crypto'
import type {
  CompilerManifest,
  CompilerPlugin,
  FactBag,
  JsonValue,
  Refusal,
} from '../../../visit/ph/sdk'
import { isObj, manifestOf } from '../../lib/plugin'
import { ACCEPTED_TESTS, VISUAL_BASELINE, greenOnBase, restrictToTests } from './checks'
import { commandRun } from './lib/facts'

const m = (id: string) => manifestOf<CompilerManifest>(id)
const TESTS = 'tests/'
const VISUAL = 'visual/'

/** git's blob id of the content: what `incremental: {by: 'blob'}` and commit-tests key on. */
export const blobOf = (bytes: Uint8Array): string =>
  createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')

export interface AcceptedTestsBody {
  tests: Array<{ path: string; blob: string; bytes: number }>
  files: string[]
  writeRefusals: string[]
  change: { project: string; sourceBranch: string; headSha: string } | null
  unitBranch: { ref: string; head: string } | null
}

const runnerField = <T>(
  resultJson: JsonValue,
  key: string,
  ok: (v: Record<string, JsonValue>) => boolean,
): T | null => {
  const v = isObj(resultJson) ? resultJson[key] : undefined
  return isObj(v) && ok(v) ? (v as unknown as T) : null
}

/**
 * Every file the Agent handed back under `tests/` is listed by its repository path (the Unit branch is
 * pushed as committed, so the path is the path it lands at); a file outside the test write path
 * (judged below `tests/`, so product code there is refused too), or a test the merge-base run reports
 * green (it proves nothing, K-341), is refused per entry.
 */
export function acceptedTests(
  files: ReadonlyMap<string, Uint8Array>,
  resultJson: JsonValue,
  facts: FactBag,
): { body: AcceptedTestsBody; refusals: Refusal[] } {
  const handed = [...files.keys()].filter((p) => p.startsWith(TESTS))
  const refusals: Refusal[] = restrictToTests(handed.map((p) => p.slice(TESTS.length))).map(
    (r) => ({ entry: TESTS + r.path, reason: r.reason }),
  )
  const run = commandRun(facts)
  const green = run && run.profileKey === 'test-new-on-base' ? (greenOnBase(run) ?? []) : []
  for (const g of green)
    if (!refusals.some((r) => r.entry === g.file))
      refusals.push({ entry: g.file, reason: 'passes-on-merge-base' })
  const refused = new Set(refusals.map((r) => r.entry))
  const tests = handed
    .filter((p) => !refused.has(p))
    .map((p) => {
      const bytes = files.get(p) as Uint8Array
      return { path: p, blob: blobOf(bytes), bytes: bytes.byteLength }
    })
  return {
    body: {
      tests,
      files: handed,
      writeRefusals: refusals
        .filter((r) => r.reason !== 'passes-on-merge-base')
        .map((r) => r.entry),
      change: runnerField(
        resultJson,
        'change',
        (v) =>
          typeof v.project === 'string' &&
          typeof v.sourceBranch === 'string' &&
          typeof v.headSha === 'string',
      ),
      unitBranch: runnerField(
        resultJson,
        'unitBranch',
        (v) => typeof v.ref === 'string' && typeof v.head === 'string',
      ),
    },
    refusals,
  }
}

export const ACCEPTED_TESTS_COMPILER: CompilerPlugin = {
  manifest: m('pkd/compiler/accepted-tests'),
  compile({ deliverable, facts }) {
    const { body, refusals } = acceptedTests(deliverable.files, deliverable.resultJson, facts)
    return {
      kind: 'compiled',
      artifacts: [
        {
          type: ACCEPTED_TESTS,
          body: body as unknown as JsonValue,
          files: body.tests.map((t) => t.path),
        },
      ],
      refusals,
    }
  },
}

// K-346 (fix-1 P-4): the screens of the visual phase; empty when it did not run.
export const VISUAL_BASELINE_COMPILER: CompilerPlugin = {
  manifest: m('pkd/compiler/visual-baseline'),
  compile({ deliverable }) {
    const screens = [...deliverable.files.entries()]
      .filter(([p]) => p.startsWith(VISUAL) && /\.png$/i.test(p))
      .map(([p, bytes]) => ({
        screen: p.slice(VISUAL.length).replace(/\.png$/i, ''),
        path: p,
        bytes: bytes.byteLength,
        hash: blobOf(bytes),
      }))
    return {
      kind: 'compiled',
      artifacts: [
        {
          type: VISUAL_BASELINE,
          body: { screens } as unknown as JsonValue,
          files: screens.map((s) => s.path),
        },
      ],
      refusals: [],
    }
  },
}

export const S3_COMPILERS: CompilerPlugin[] = [ACCEPTED_TESTS_COMPILER, VISUAL_BASELINE_COMPILER]
