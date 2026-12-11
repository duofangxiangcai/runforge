// S3 `qa` plugins (PKD §5.5, §6): the CI-cause Source, Rule ci-conclusive and Deriver (also read by
// S4 and S5), repo-tree, the phase Checks, accepted-tests / visual-baseline Compilers, the qa
// Composer, commit-tests and quarantine-update. S3 reuses diff, path-policy, artifact, ledger-write,
// notify, by-fault, integration and ci-file-content from earlier stations.
import type { AnyPlugin } from '../../../visit/ph/sdk'
import { S3_CHECKS } from './checks'
import { S3_COMPILERS } from './compilers'
import { QA_COMPOSER } from './composer'
import { S3_EFFECTORS } from './effectors'
import { CI_CAUSE_DERIVER, S3_RULES } from './rules'
import { S3_SOURCES } from './sources'

export const S3_PLUGINS: AnyPlugin[] = [
  ...S3_SOURCES,
  ...S3_COMPILERS,
  ...S3_CHECKS,
  ...S3_RULES,
  QA_COMPOSER,
  ...S3_EFFECTORS,
  CI_CAUSE_DERIVER,
]
