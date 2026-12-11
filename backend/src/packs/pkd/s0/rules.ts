// S0 Rules (PKD §6.4) and the PKD by-fault Locator (§6.6). Rules are total over every FactValue state:
// anything but content answers false (PI-4).
import { BY_FAULT_LOCATOR } from '../../../visit/ph/core-plugins'
import type {
  LocatorManifest,
  LocatorPlugin,
  RuleManifest,
  RulePlugin,
} from '../../../visit/ph/sdk'
import { contentOf, isObj, manifestOf, strList } from '../../lib/plugin'

const m = (id: string) => manifestOf<RuleManifest>(id)

// Start admit: only toolchain Runs act on an unbound repository (K-384 counterpart).
export const REPO_HAS_BINDING: RulePlugin = {
  manifest: m('pkd/rule/repo-has-binding'),
  test: (facts) => facts.get('pkd.runtime-binding@1').state === 'content',
}

// K-281: the second S0 gate only when discovery proposed other repositories.
export const REPO_SET_NEEDED: RulePlugin = {
  manifest: m('pkd/rule/repo-set-needed'),
  test(facts) {
    const c = contentOf<unknown[]>(facts, 'pkd.repo-candidates@1')
    return Array.isArray(c) && c.length > 0
  },
}

// K-281: write-repo-set only after a person chose the repositories.
export const REPO_SET_DECIDED: RulePlugin = {
  manifest: m('pkd/rule/repo-set-decided'),
  test(facts) {
    const a = contentOf<{ name?: string; record?: Record<string, unknown> }>(facts, 'core.action@1')
    return (
      !!a && a.name === 'accept' && isObj(a.record) && strList(a.record.chosenArtifacts).length > 0
    )
  },
}

// K-348, F-177: Finding.fault decides; the station's own layer and `author` retry here.
export const PKD_BY_FAULT: LocatorPlugin = {
  manifest: manifestOf<LocatorManifest & { origins: string[] }>('pkd/locator/by-fault'),
  locate: (input) => BY_FAULT_LOCATOR.locate(input),
}

export const S0_RULES: RulePlugin[] = [REPO_HAS_BINDING, REPO_SET_NEEDED, REPO_SET_DECIDED]
