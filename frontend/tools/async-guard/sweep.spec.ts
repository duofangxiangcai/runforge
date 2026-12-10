import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { actionsOf, countByFile, scannedFiles, sweep, type RuleId } from './sweep'

// The tree-wide half of the two async-lifetime families. `asyncGuard.spec.ts` proves the helper
// behaves; this proves every call site uses it -- including call sites nobody has written yet, which
// is the only form of the assertion that stops either defect coming back.
//
// Gate shape, copied from `scripts/ratchets/trailer-sweep.js` + `ops/trailer-sweep/baseline.json`: a committed
// per-file count that may only SHRINK. The conversion of the whole tree is not this branch's job, so
// the known-unconverted sites are named in the baseline; a new one, in a new file or an old one,
// pushes a count above its baseline and fails here.
//
// Lowering a number is what a conversion does, and `UPDATE_ASYNC_GUARD_BASELINE=1` rewrites the file
// from the current tree. Raising one is a deliberate edit with a reason, never automatic.

const FRONTEND_ROOT = process.cwd()
const BASELINE_PATH = join(FRONTEND_ROOT, '..', 'ops', 'async-guard', 'baseline.json')

interface Baseline {
  note: string
  rules: Record<RuleId, Record<string, number>>
}

const RULES: RuleId[] = ['stale-result', 'unsurfaced-failure']

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline
}

describe('async guard sweep', () => {
  const violations = sweep(FRONTEND_ROOT)
  const actual = countByFile(violations)

  if (process.env.UPDATE_ASYNC_GUARD_BASELINE === '1') {
    const current = readBaseline()
    writeFileSync(
      BASELINE_PATH,
      `${JSON.stringify({ note: current.note, rules: actual }, null, 2)}\n`,
      'utf8',
    )
  }

  const baseline = readBaseline()

  // Guards the gate itself. A sweep that stops finding files, or an action enumeration that stops
  // matching `defineStore`, would make every assertion below pass by looking at nothing.
  it('scans the modules both families name', () => {
    const files = scannedFiles(FRONTEND_ROOT)
    expect(files.length).toBeGreaterThan(100)
    expect(files).toContain('src/stores/workflow.ts')
    expect(files).toContain('src/components/WorkTable.vue')
    expect(files).toContain('src/views/RunView.vue')
    expect(files).toContain('src/harness/HarnessPage.vue')
    expect(files).toContain('src/workflow/components/HumanGatePanel.vue')
  })

  it('still enumerates store actions', () => {
    const actions = actionsOf(FRONTEND_ROOT, 'src/stores/workflow.ts')
    expect(actions).toContain('openDetail')
    expect(actions).toContain('loadBoard')
    expect(actions).toContain('loadRuns')
  })

  describe.each(RULES)('%s', (rule) => {
    it('has no violation in a file the baseline does not name', () => {
      const unknown = Object.keys(actual[rule]).filter((file) => !(file in baseline.rules[rule]))
      expect(
        unknown.map((file) => `${file}: ${actual[rule][file]}`),
        'a file with a new violation of this rule',
      ).toEqual([])
    })

    it('has no more violations per file than the baseline records', () => {
      const grown = Object.entries(actual[rule])
        .filter(([file, count]) => count > (baseline.rules[rule][file] ?? 0))
        .map(([file, count]) => `${file}: ${count} > ${baseline.rules[rule][file] ?? 0}`)
      expect(grown, 'a file whose violation count grew').toEqual([])
    })

    it('has a baseline that records no file that is already clean', () => {
      // Keeps the baseline honest in the other direction: a converted file must be REMOVED from it,
      // so the number on the page is the number of sites actually left.
      const stale = Object.keys(baseline.rules[rule]).filter((file) => !(file in actual[rule]))
      expect(stale, 'a baseline entry for a file with no violations left').toEqual([])
    })
  })

  // The sites this branch converted, asserted by name rather than by count, so a later change that
  // re-introduces the defect there fails with the site's name rather than an arithmetic surprise.
  it('keeps the converted sites converted', () => {
    const converted = [
      'src/stores/activity.ts:load',
      'src/stores/activity.ts:loadMore',
      'src/stores/activity.ts:select',
      'src/stores/approvalConfigs.ts:loadDetail',
      'src/stores/handoff.ts:load',
      'src/stores/handoff.ts:generateSummary',
      'src/stores/handoffEntries.ts:loadDay',
      'src/stores/handoffEntries.ts:loadRangeCards',
      'src/stores/mr.ts:select',
      'src/stores/runApproval.ts:load',
      'src/stores/terminal.ts:openTab',
      'src/stores/workflow.ts:openDetail',
      'src/stores/workflow.ts:loadRunEvents',
      'src/stores/workflowDescriptors.ts:open',
      'src/stores/workflowDescriptors.ts:loadLayout',
      'src/handoff/components/HandoffEntryAssist.vue:runAssist',
      'src/handoff/components/HandoffEntryClarifyDialog.vue:runRound',
      'src/components/run/transcript/TranscriptDialog.vue:loadMore',
      'src/components/run/transcript/TranscriptDialog.vue:readWhole',
      'src/harness/HarnessPage.vue:loadGate',
      'src/harness/HarnessPage.vue:loadMaterial',
      'src/harness/HarnessPage.vue:loadAnswerTarget',
      'src/harness/HarnessPage.vue:loadEscalation',
    ]
    // Named functions only: a line-numbered anonymous name would drift and make this pass by not
    // matching. The two converted watchers are covered by the rule above instead -- their files are
    // absent from the baseline, so any violation in them fails there.
    const open = new Set(
      violations.filter((v) => v.rule === 'stale-result').map((v) => `${v.file}:${v.name}`),
    )
    expect(
      converted.filter((site) => open.has(site)),
      'a converted site with a stale-result violation again',
    ).toEqual([])
  })
})
