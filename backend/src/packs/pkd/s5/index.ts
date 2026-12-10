// S5 `release-gate` and `release` plugins (PKD §5.7, §6), ported from the old harness/station5
// (ladder, ladder-progress, deployed, verdict, deploy-failure) to the PH signatures. Reused, not
// registered here: ci-cause Source (S3), mr-state Source and ci-green Rule (S4), core/source/ledger,
// pkd/effector/ledger-write (S0, Ledger `release` writes in ./ledger.ts) and pkd/locator/by-fault (S0).
// PI-5: no S5 plugin writes to a deploy port; there is no deploy or rollback Effector.
import type { AnyPlugin } from '../../../visit/ph/sdk'
import { S5_CHECKS } from './checks'
import { S5_RULES } from './rules'
import { S5_SOURCES } from './sources'

export const S5_PLUGINS: AnyPlugin[] = [...S5_SOURCES, ...S5_CHECKS, ...S5_RULES]
