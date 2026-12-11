// S0 `spec` plugins, plus the flow-header plugins (intake, repo-has-binding, ticket-comment, notify)
// and the shared ones later stations reuse (artifact, reentry, kb, ledger-write, by-fault).
import type { AnyPlugin } from '../../../visit/ph/sdk'
import { SPEC_BUNDLE_COMPILER } from './compiler'
import { S0_CHECKS } from './checks'
import { S0_EFFECTORS } from './effectors'
import { PKD_BY_FAULT, S0_RULES } from './rules'
import { S0_SOURCES } from './sources'

export const S0_PLUGINS: AnyPlugin[] = [
  ...S0_SOURCES,
  SPEC_BUNDLE_COMPILER,
  ...S0_CHECKS,
  ...S0_RULES,
  PKD_BY_FAULT,
  ...S0_EFFECTORS,
]
