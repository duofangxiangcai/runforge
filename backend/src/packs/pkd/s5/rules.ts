// S5 Rules (PKD §6.4). Total over every FactValue state; anything that is not content answers the
// side that does not let a release through on its own (PI-4).
import type { FactBag, JsonValue, RuleManifest, RulePlugin } from '../../../visit/ph/sdk'
import { contentOf, isObj, manifestOf, str } from '../../lib/plugin'
import { diffFiles, touches } from '../s3/lib/facts'
import {
  currentLevel,
  ladderOf,
  previousLevelReleased,
  releaseEntries,
  type Level,
} from './lib/release'

const m = (id: string) => manifestOf<RuleManifest>(id)

/** The current Repeat level from core.run@1 (`repeat.index` or `level.index`), when the caller states it. */
function runLevel(facts: FactBag, ladder: readonly Level[]): Level | null {
  const run = contentOf<Record<string, JsonValue>>(facts, 'core.run@1')
  if (!run) return null
  const pick = (v: JsonValue | undefined): number | null =>
    isObj(v) && typeof v.index === 'number' ? v.index : null
  const index = pick(run.repeat) ?? pick(run.level)
  return index === null ? null : (ladder.find((l) => l.index === index) ?? null)
}

// K-366: a go only where the level asks for one. A level the caller cannot name asks for a go
// (a person decides rather than nobody); a one-level ladder is its own current level.
export const LEVEL_NEEDS_GO: RulePlugin = {
  manifest: m('pkd/rule/level-needs-go'),
  test(facts) {
    const ladder = ladderOf(facts)
    if (!ladder) return true
    const level = runLevel(facts, ladder) ?? (ladder.length === 1 ? ladder[0] : null)
    return level ? level.needsGo : true
  },
}

// K-367: the go binds to the level below being released (and not rolled back).
export const PREVIOUS_LEVEL_RELEASED: RulePlugin = {
  manifest: m('pkd/rule/previous-level-released'),
  test(facts) {
    const ladder = ladderOf(facts)
    const entries = releaseEntries(facts)
    if (!ladder || !entries) return false
    const level = currentLevel(ladder, entries)
    return level !== null && previousLevelReleased(ladder, entries, level)
  },
}

// K-370: no active runtime binding (absent, or not readable as content).
export const BINDING_ABSENT: RulePlugin = {
  manifest: m('pkd/rule/binding-absent'),
  test: (facts) => facts.get('pkd.runtime-binding@1').state !== 'content',
}

// K-370, F-218, WFR V-64: a declared boolean `config` switch, read from core.config@1.
export const CONFIG_SWITCH: RulePlugin = {
  manifest: m('pkd/rule/config-switch'),
  test(facts, params) {
    const key = str(params, 'key')
    const cfg = contentOf<Record<string, JsonValue>>(facts, 'core.config@1')
    return !!key && !!cfg && cfg[key] === true
  },
}

// K-370, fix-1 P-9: a person confirmed advancing without a binding (the newest go entry says so).
export const CONFIRMED_WITHOUT_BINDING: RulePlugin = {
  manifest: m('pkd/rule/confirmed-without-binding'),
  test(facts) {
    const entries = releaseEntries(facts)
    if (!entries) return false
    const go = [...entries].reverse().find((e) => !!e.go)
    return !!go?.go?.withoutBinding
  },
}

// K-369: what `deploy-not-observed` awaits — a settled deploy record of the merge on the level.
export const LEVEL_DEPLOYED: RulePlugin = {
  manifest: m('pkd/rule/level-deployed'),
  test(facts) {
    const r = contentOf<{ status?: string }>(facts, 'pkd.deploy-record@1')
    return !!r && (r.status === 'synced' || r.status === 'failed')
  },
}

// K-369: what `binding-not-active` awaits — the binding is there and active.
export const BINDING_OBSERVED: RulePlugin = {
  manifest: m('pkd/rule/binding-observed'),
  test(facts) {
    const b = contentOf<{ active?: boolean }>(facts, 'pkd.runtime-binding@1')
    return !!b && b.active === true
  },
}

// K-352, F-209: a manual advance out of the review station (past S4, i.e. merging without the review)
// is refused while the change touches a sensitive path, unless `sensitivePathsBlockAdvance` is
// switched off (default true). An unreadable diff refuses (PI-4). Other stations advance freely.
export const ADVANCE_ALLOWED: RulePlugin = {
  manifest: m('pkd/rule/advance-allowed'),
  test(facts, params) {
    const cfg = contentOf<Record<string, JsonValue>>(facts, 'core.config@1')
    if (cfg?.sensitivePathsBlockAdvance === false) return true
    const run = contentOf<Record<string, JsonValue>>(facts, 'core.run@1')
    const guarded = str(params, 'station') ?? 'review'
    if (!run || run.station !== guarded) return true
    return diffFiles(facts) !== null && !touches(facts, 'sensitive')
  },
}

export const S5_RULES: RulePlugin[] = [
  ADVANCE_ALLOWED,
  LEVEL_NEEDS_GO,
  PREVIOUS_LEVEL_RELEASED,
  BINDING_ABSENT,
  CONFIG_SWITCH,
  CONFIRMED_WITHOUT_BINDING,
  LEVEL_DEPLOYED,
  BINDING_OBSERVED,
]
