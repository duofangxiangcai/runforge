// What `pkd/effector/ledger-write` writes into Ledger `release` (key repo, mergeSha, level; K-365,
// K-367, K-373). The go entry is the go action's own evidence (record-go, `onAct`) or the automatic
// one of a level without a go (record-go-not-needed); `released` is record-level-released.
import type { EffectRequest, JsonValue } from '../../../visit/ph/sdk'
import { actionRecord } from '../../lib/effect'
import { isObj, str } from '../../lib/plugin'
import { currentLevel, entriesOf, levelParam, parseLadder, type Level } from './lib/release'

export interface ReleaseWrite {
  keyParts: Record<string, string>
  payload: JsonValue
}

const obj = (v: unknown): Record<string, JsonValue> =>
  isObj(v as JsonValue) ? (v as Record<string, JsonValue>) : {}
/** A bound fact's value: either the raw value or a FactValue `{state: 'content', value}`. */
const factValue = (v: JsonValue | undefined): JsonValue | undefined =>
  isObj(v) && v.state === 'content' && 'value' in v ? v.value : v

/** The merge commit and the level an Effect is about; throws when the Effect cannot name them. */
export function releaseTarget(req: EffectRequest): { mergeSha: string; level: Level } {
  const p = obj(req.params)
  const bound = obj(actionRecord(req)?.boundFacts)
  const ciMerge = obj(factValue(bound['ci-merge']))
  const mergeSha =
    (typeof ciMerge.sha === 'string' && ciMerge.sha) ||
    (typeof obj(p.run).mergeSha === 'string' && (obj(p.run).mergeSha as string)) ||
    (typeof obj(p.level).mergeSha === 'string' && (obj(p.level).mergeSha as string)) ||
    str(req.params, 'mergeSha')
  let level = levelParam(req.params)
  if (!level) {
    // The go action binds the ladder and the release Ledger (G-10): the level is where the merge stands.
    const ladder = parseLadder(factValue(bound.ladder))
    const ledger = obj(factValue(bound['release-ledger']))
    if (ladder.ok)
      level = currentLevel(
        ladder.levels,
        entriesOf(Array.isArray(ledger.entries) ? ledger.entries : []),
        mergeSha || undefined,
      )
  }
  if (!mergeSha || !level) {
    throw new Error(
      `release Ledger write cannot name its key: mergeSha=${mergeSha || 'unknown'}, level=${level ? level.index : 'unknown'}`,
    )
  }
  return { mergeSha, level }
}

export function releaseLedgerWrites(req: EffectRequest): ReleaseWrite[] {
  const entry = str(req.params, 'entry')
  const { mergeSha, level } = releaseTarget(req)
  const keyParts = { mergeSha, level: String(level.index) }
  const base = { mergeSha, level: level.index, env: level.env }
  if (entry === 'go') {
    const rec = actionRecord(req)
    const auto = isObj(req.params) && req.params.auto === true
    const gate = rec ? (str(rec, 'gate') ?? str(rec, 'gateId')) : null
    const actor = rec
      ? typeof rec.actor === 'string'
        ? rec.actor
        : isObj(rec.actor)
          ? (str(rec.actor, 'userId') ?? str(rec.actor, 'id'))
          : null
      : null
    return [
      {
        keyParts,
        payload: {
          ...base,
          go: {
            by: auto ? null : actor,
            at: req.meta.now,
            auto,
            withoutBinding: gate === 'confirm-without-binding',
          },
        },
      },
    ]
  }
  if (entry === 'released')
    return [{ keyParts, payload: { ...base, released: { at: req.meta.now } } }]
  throw new Error(`release Ledger: unknown entry "${entry ?? ''}" (go | released)`)
}
