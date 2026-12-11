// S6 `docs` plugins (PKD §5.8, §6), ported from the old core/docs/station6 (eligibility, write-step,
// held drafts) and core/kb/write (forced class, the mechanical checks) to the PH signatures. Reused,
// not registered here: artifact (S0), diff / path-policy (S2), core/source/ledger, ledger-write (S0;
// Ledger `docs` writes in ./ledger.ts) and by-fault (S0). PI-7: documentation never blocks `done`;
// what needs a person becomes a PendingItem (detached doc-confirm, panel-round Limit).
import type { AnyPlugin } from '../../../visit/ph/sdk'
import { S6_CHECKS } from './checks'
import { DOC_CHANGE_COMPILER } from './compiler'
import { DOCS_COMPOSER } from './composer'
import { WIKI_WRITE } from './effectors'
import { S6_RULES } from './rules'
import { WIKI_PAGE_SOURCE } from './sources'

export const S6_PLUGINS: AnyPlugin[] = [
  WIKI_PAGE_SOURCE,
  DOC_CHANGE_COMPILER,
  ...S6_CHECKS,
  ...S6_RULES,
  DOCS_COMPOSER,
  WIKI_WRITE,
]
