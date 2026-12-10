import type { ReviewVerdict } from '../../kb/write/write-shapes'
import { parseFencedJson } from '../../util/fenced-json'

// The model's answer into the gate's verdict. JSON, because the guidelines say so: "Verdict. JSON,
// so the harness can interpret the result."
//
// **Every failure here is a refusal, and none of them is an approval.** An unreadable answer and a
// rejection both leave the draft unapproved, and only one of them is a judgement — but the remedy is
// the same, so they share a kind and the detail tells them apart. The alternative reading, "it did
// not say no, so it meant yes", is how a gate becomes decorative, and this is the file where that
// mistake would be one missing `else`.

export const UNREADABLE_VERDICT_DETAIL =
  'the doc-review agent answered in a form this harness cannot read, so no verdict was given; ' +
  'the draft is not approved on an answer nobody could interpret'

interface ReviewAnswer {
  verdict: 'approved' | 'refused'
  detail?: string
  findings?: string[]
}

const isAnswer = (value: unknown): value is ReviewAnswer =>
  !!value &&
  typeof value === 'object' &&
  ((value as ReviewAnswer).verdict === 'approved' || (value as ReviewAnswer).verdict === 'refused')

const unreadable = (): ReviewVerdict => ({ kind: 'refused', detail: UNREADABLE_VERDICT_DETAIL })

export function readVerdict(raw: string): ReviewVerdict {
  const parsed = parseFencedJson(raw)
  if (!isAnswer(parsed)) return unreadable()
  if (parsed.verdict === 'approved') return { kind: 'approved' }

  // EVERY finding, never the first. A refusal naming one of four problems sends the author back for
  // four rounds, and the round cap is two.
  // `isAnswer` narrows the verdict field only; `detail` and `findings` are model-written, so each is
  // guarded on its own (a mistyped `findings` still leaves a usable `detail`).
  const listed = (Array.isArray(parsed.findings) ? parsed.findings : []).filter(
    (f): f is string => typeof f === 'string' && f.trim() !== '',
  )
  const stated = typeof parsed.detail === 'string' ? parsed.detail.trim() : ''
  const detail = [stated, ...listed].filter((part) => !!part).join('; ')
  return {
    kind: 'refused',
    // A refusal with no reason is a fault in the reviewer, and saying so beats an empty sentence.
    detail:
      detail === '' ? 'the doc-review agent refused the draft without giving a reason' : detail,
  }
}
