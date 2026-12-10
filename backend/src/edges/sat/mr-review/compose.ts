import { classifySensitive } from '../../../agent/sensitive'
import type { SensitiveVerdict } from '../../../agent/sensitive'
import type {
  ChangedFile,
  FileFinding,
  MrSnapshot,
  ReviewNote,
  RiskFlag,
} from './review-shape'

// Review composition, pure (DESIGN-0004 §Compose). This is the `mock | real` **model** seam: the demo
// derives a deterministic review from the diff (no model call); a real deployment swaps this for the
// model via a bound agent (DESIGN-0015) + the review prompt (REQ-0023) behind the same `composeReview`
// signature. The output shape (summary · per-file findings · risk flags · escalate) is final, so the
// worker + page code against it unchanged when the real model lands.
//
// Sensitivity reuses the **shared** classifier (`agent/sensitive.ts`) over the whole diff: a change
// touching schema/auth/payment/PII is flagged for human escalation and never raised to `ai-auto`
// (consistent with the relay + agent rules).

// Heuristic per-file notes — deterministic signals a reviewer would call out. Kept conservative; the
// real model produces richer prose, but the contract (a note per changed file) is the same.
const FILE_SIGNALS: Array<{ test: RegExp; note: string }> = [
  {
    test: /\.spec\.|\.test\./i,
    note: 'Test file — confirm the new behaviour is actually asserted.',
  },
  {
    test: /(^|\/)migrations?\//i,
    note: 'Schema migration — verify it is reversible and backfilled.',
  },
  {
    test: /\.(env|secret|pem|key)$/i,
    note: 'Looks credential-adjacent — ensure no secret is committed.',
  },
  { test: /package(-lock)?\.json$/i, note: 'Dependency change — check the lockfile and licences.' },
]

function fileFinding(file: ChangedFile): FileFinding {
  const signal = FILE_SIGNALS.find((s) => s.test.test(file.path))
  if (signal) {
    return { path: file.path, note: signal.note }
  }
  const added = (file.diff.match(/^\+/gm) ?? []).length
  const removed = (file.diff.match(/^-/gm) ?? []).length
  return {
    path: file.path,
    note: `+${added} / -${removed} lines — reviewed, no blocking issue found.`,
  }
}

// The deterministic sensitivity verdict + its risk flags over the whole diff. Shared by the mock and
// the model-backed composition so the escalation gate is identical (security.md: never ai-auto).
export function sensitivityRisks(files: ChangedFile[]): {
  verdict: SensitiveVerdict
  risks: RiskFlag[]
} {
  const verdict = classifySensitive({
    kind: 'code',
    content: files.map((f) => `${f.path}\n${f.diff}`).join('\n'),
  })
  const risks: RiskFlag[] = verdict.areas.map((area) => ({
    area,
    note: `Touches ${area} — sensitive change, human review required (never ai-auto).`,
  }))
  return { verdict, risks }
}

// Compose the review note for the given snapshot over the (already size-guarded) changed files.
// `truncationReason` (when the diff was truncated) is surfaced as a risk so the partial review is
// honest about what it did not see.
export function composeReview(
  snapshot: MrSnapshot,
  files: ChangedFile[],
  truncationReason?: string,
): ReviewNote {
  const findings = files.map(fileFinding)

  const { verdict, risks } = sensitivityRisks(files)
  if (truncationReason) {
    risks.push({ area: 'coverage', note: truncationReason })
  }

  const summary = verdict.sensitive
    ? `AI review of !${snapshot.iid} "${snapshot.title}": ${findings.length} file(s) reviewed. ` +
      `Sensitive areas (${verdict.areas.join(', ')}) — escalated for human review.`
    : `AI review of !${snapshot.iid} "${snapshot.title}": ${findings.length} file(s) reviewed, ` +
      `no blocking issues. Advisory only — merge stays human-gated.`

  return {
    summary,
    findings,
    risks,
    escalate: verdict.sensitive,
    headSha: snapshot.headSha,
  }
}

// A Markdown code span that holds any path on one line: its fence is longer than the longest backtick
// run inside, so a backtick in the path cannot close it early.
function codeSpan(text: string): string {
  const flat = text.replaceAll(/\s+/g, (run) => (/[\r\n]/.test(run) ? ' ' : run))
  const runs = flat.match(/`+/g) ?? []
  const fence = '`'.repeat(Math.max(0, ...runs.map((r) => r.length)) + 1)
  return runs.length ? `${fence} ${flat} ${fence}` : `${fence}${flat}${fence}`
}

// Model-written text inside a list item: continuation lines are indented so they stay in the item.
const inItem = (text: string): string => text.replace(/\r?\n/g, '\n  ')

// Render the review note to the comment body the worker posts (the bounded `mr.comment` write payload).
// Paths, notes and risks may come from the model or the MR author, so they are kept inside their
// list items rather than pasted in raw.
export function renderReviewBody(note: ReviewNote): string {
  const lines = [note.summary, '']
  for (const f of note.findings) {
    lines.push(`- ${codeSpan(f.path)}: ${inItem(f.note)}`)
  }
  if (note.risks.length) {
    lines.push('', '**Risks:**')
    for (const r of note.risks) {
      lines.push(`- _${inItem(r.area)}_: ${inItem(r.note)}`)
    }
  }
  lines.push(
    '',
    note.escalate ? '⚠️ Escalated — human review required.' : '🤖 AI review done (advisory).',
  )
  return lines.join('\n')
}
