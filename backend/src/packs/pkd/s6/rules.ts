// S6 Rules (PKD §6.4). Total over every FactValue state.
import type { FactBag, JsonValue, RuleManifest, RulePlugin } from '../../../visit/ph/sdk'
import { contentOf, isObj, ledgerFact, manifestOf } from '../../lib/plugin'
import { handoverOf, releaseEntries } from '../s5/lib/release'
import type { DocChange } from './lib/doc'

const m = (id: string) => manifestOf<RuleManifest>(id)

// G-01, K-377, F-224 (old station6WorkFor / handoverFor): docs run only for a change a level
// released (none sitting rolled back), or whose release a person confirmed without a binding.
export const DOCS_ELIGIBLE: RulePlugin = {
  manifest: m('pkd/rule/docs-eligible'),
  test(facts) {
    const entries = releaseEntries(facts)
    return !!entries && handoverOf(entries).kind !== 'not-shipped'
  },
}

/** The doc-change body from a pkd.artifact@1 fact (accepted Artifact or a bare body). */
export function docChangeFact(facts: FactBag): DocChange | null {
  const a = contentOf<Record<string, JsonValue>>(facts, 'pkd.artifact@1')
  if (!a) return null
  if (a.type !== undefined && a.type !== 'pkd.doc-change@1') return null
  const body = (isObj(a.body) ? a.body : a) as unknown as DocChange
  return Array.isArray(body.pages) ? body : null
}

// K-378: nothing to write → no Effect.
export const HAS_DOC_CHANGE: RulePlugin = {
  manifest: m('pkd/rule/has-doc-change'),
  test(facts) {
    const c = docChangeFact(facts)
    return !!c && !c.nothingToWrite && c.pages.length > 0
  },
}

// F-230: a removal or an L1–L3 change needs a person. Not knowing the classes asks for one.
export const NEEDS_HUMAN_CONFIRMATION: RulePlugin = {
  manifest: m('pkd/rule/needs-human-confirmation'),
  test(facts) {
    const f = facts.get('pkd.doc-classes@1')
    if (f.state !== 'content') return true
    return isObj(f.value) ? f.value.forced !== false : true
  },
}

// K-382, F-231: the reviewers rejected the draft this ticket's docs Ledger holds; confirm is refused.
export const REVIEWER_REJECTED: RulePlugin = {
  manifest: m('pkd/rule/reviewer-rejected'),
  test(facts) {
    const l = ledgerFact<{ entries?: Array<{ state?: string; payload?: JsonValue }> }>(
      facts,
      'docs',
    )
    if (!l || !Array.isArray(l.entries)) return false
    return l.entries.some(
      (e) =>
        e.state !== 'cleared' &&
        isObj(e.payload ?? null) &&
        (e.payload as Record<string, JsonValue>).entry === 'review-rejected',
    )
  },
}

// K-381, K-382, fix-1 P-5: the action is a PendingItem `confirm` (or a gate action named confirm).
export const ACTION_IS_CONFIRM: RulePlugin = {
  manifest: m('pkd/rule/action-is-confirm'),
  test(facts) {
    const a = contentOf<{ name?: string; args?: JsonValue }>(facts, 'core.action@1')
    if (!a) return false
    if (a.name === 'confirm') return true
    return (
      a.name === 'pendingItem.act' &&
      isObj(a.args ?? null) &&
      (a.args as Record<string, JsonValue>).action === 'confirm'
    )
  },
}

export const S6_RULES: RulePlugin[] = [
  DOCS_ELIGIBLE,
  HAS_DOC_CHANGE,
  NEEDS_HUMAN_CONFIRMATION,
  REVIEWER_REJECTED,
  ACTION_IS_CONFIRM,
]
