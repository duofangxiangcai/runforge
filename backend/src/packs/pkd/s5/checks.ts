// S5 `release` Checks (PKD §6.3): release declaration vs pipeline, the per-level outcome, a deploy
// seen before its go, and the protected branch at exit. Pure over prefetched facts.
import type { CheckManifest, CheckPlugin } from '../../../visit/ph/sdk'
import { contentOf, manifestOf, verdict, type RedSpec } from '../../lib/plugin'
import {
  goOf,
  ladderOf,
  levelOutcome,
  releaseEntries,
  type DeployRecord,
  type ProbeResult,
} from './lib/release'

const m = (id: string) => manifestOf<CheckManifest>(id)

type Declaration = {
  declPath: string
  ciPath: string
  deployJobs: string[]
  pipelineJobs: string[]
  ciFilePresent: boolean
}

// K-375, F-221: every deploy job the release declaration names exists in the pipeline.
export const RELEASE_DECLARATION: CheckPlugin = {
  manifest: m('pkd/check/release-declaration'),
  evaluate(input) {
    const src = this.manifest.id
    const d = contentOf<Declaration>(input.facts, 'pkd.pipeline-declaration@1')
    if (!d) {
      // Nothing declared: nothing can contradict the pipeline; stated, never silent.
      return verdict(src, 'implementation', [], [], {
        advisory: [
          { category: 'no-declaration', title: 'the repository has no release declaration' },
        ],
      })
    }
    const reds: RedSpec[] = d.deployJobs
      .filter((j) => !d.pipelineJobs.includes(j))
      .map((j) => ({
        category: `missing-job:${j}`,
        title: `the release declaration names deploy job "${j}", which ${d.ciPath} does not define`,
        path: d.ciPath,
      }))
    return verdict(src, 'implementation', reds)
  },
}

// F-219, F-220, K-371: one outcome per level by priority; a failure is an environment Finding, so the
// Locator puts the Visit in Hold(failure) and release resumes the same Visit (K-202, K-372).
export const LEVEL_OUTCOME: CheckPlugin = {
  manifest: m('pkd/check/level-outcome'),
  evaluate(input) {
    const src = this.manifest.id
    const deploy = contentOf<DeployRecord>(input.facts, 'pkd.deploy-record@1')
    if (!deploy)
      return verdict(src, 'environment', [
        { category: 'no-deploy-record', title: 'no deploy record for this level' },
      ])
    const probes = contentOf<{ probes?: ProbeResult[] }>(input.facts, 'pkd.probe-result@1')
    const level = (ladderOf(input.facts) ?? []).find((l) => l.index === deploy.level)
    const o = levelOutcome(
      deploy,
      probes && Array.isArray(probes.probes) ? probes.probes : null,
      level?.probes ?? [],
    )
    if (o.kind === 'passed') return verdict(src, 'environment', [])
    return verdict(src, 'environment', [
      {
        category: `${o.kind}:${deploy.env}`,
        title: o.detail,
        severity: 'blocker',
        // UC-S5-6: a deploy or verification failure is not a code defect; nothing goes back to S2.
        detail: `${o.detail}. This is not a code defect; the work order is not returned to implementation.`,
      },
    ])
  },
}

// K-366, K-148, C13: a deploy observed before the level's go is reported, never blocking.
export const DEPLOY_BEFORE_GO: CheckPlugin = {
  manifest: m('pkd/check/deploy-before-go'),
  evaluate(input) {
    const src = this.manifest.id
    const deploy = contentOf<DeployRecord>(input.facts, 'pkd.deploy-record@1')
    const entries = releaseEntries(input.facts)
    if (!deploy || !entries) return verdict(src, 'environment', [])
    const go = goOf(entries, deploy.level, deploy.mergeSha)
    const early = !go || Date.parse(go.at) > Date.parse(deploy.observedAt)
    return verdict(src, 'environment', [], [], {
      advisory: early
        ? [
            {
              category: `deploy-before-go:${deploy.env}`,
              title: `${deploy.env} was deployed (build ${deploy.build}) before its go was recorded`,
            },
          ]
        : [],
    })
  },
}

type Protection = { branch: string; protected: boolean; allowForcePush?: boolean }

// K-364: the target branch is still protected when the release leaves the station.
export const PROTECTED_BRANCH_CHECK: CheckPlugin = {
  manifest: m('pkd/check/protected-branch'),
  evaluate(input) {
    const src = this.manifest.id
    const p = contentOf<Protection>(input.facts, 'pkd.protected-branch@1')
    if (!p)
      return verdict(src, 'environment', [
        { category: 'protection-unknown', title: 'the target branch protection could not be read' },
      ])
    const reds: RedSpec[] = []
    if (!p.protected)
      reds.push({
        category: `unprotected:${p.branch}`,
        title: `branch ${p.branch} is not protected`,
      })
    else if (p.allowForcePush)
      reds.push({
        category: `force-push:${p.branch}`,
        title: `branch ${p.branch} allows force push`,
      })
    return verdict(src, 'environment', reds)
  },
}

export const S5_CHECKS: CheckPlugin[] = [
  RELEASE_DECLARATION,
  LEVEL_OUTCOME,
  DEPLOY_BEFORE_GO,
  PROTECTED_BRANCH_CHECK,
]
