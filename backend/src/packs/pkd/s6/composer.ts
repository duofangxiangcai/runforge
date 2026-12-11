// S6 `pkd/composer/docs` (PKD §6.5, K-378): gating reds decide; nothing to write is a pass with no
// Effect (has-doc-change gates write-wiki). Ineligibility never reaches here (Station.eligible, G-01).
// Minor Findings a passed Check carries stay visible as advisory.
import type { ComposerManifest, ComposerPlugin, Finding, Red } from '../../../visit/ph/sdk'
import { manifestOf } from '../../lib/plugin'

export const DOCS_COMPOSER: ComposerPlugin = {
  manifest: manifestOf<ComposerManifest>('pkd/composer/docs'),
  compose({ verdicts }) {
    const reds: Red[] = []
    const advisory: Finding[] = []
    const questions: Finding[] = []
    for (const v of verdicts) {
      for (const f of v.findings) {
        if (f.kind === 'question') questions.push(f)
        else if (v.outcome === 'red' && v.force === 'gating' && f.severity !== 'minor')
          reds.push({ gateId: v.gateId, finding: f, unit: f.locus?.unit ?? null })
        else advisory.push(f)
      }
    }
    return {
      kind: 'concluded',
      conclusion: {
        passed: reds.length === 0,
        reds,
        advisory,
        questions,
        demotions: [],
        flippedAttempts: [],
      },
    }
  },
}
