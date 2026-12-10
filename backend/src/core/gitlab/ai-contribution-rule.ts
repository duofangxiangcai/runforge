// The single source of truth for the `AI-Contribution` commit trailer the repo standard requires
// (git-convention.md: every commit carries `AI-Contribution: human|ai-reviewed|ai-auto`). It feeds the
// GitLab **server-side pre-receive hook** that rejects a push whose commit message lacks the trailer —
// the hook (`scripts/gitlab/gitlab-server-hook/`) and its runbook mirror the value produced here so the
// enforced rule and this tested spec never drift.

// The three allowed contribution markers. These are commit trailer values only: the MR axis
// (review-shape.ts) is a different fact, an AI reviewer having run, and uses its own label
// (`ai-review-label.ts`) so that no MR label can ever read as this trailer's `ai-reviewed`.
export const AI_CONTRIBUTION_VALUES = ['human', 'ai-reviewed', 'ai-auto'] as const

// The address of the AI co-author trailer (`Co-Authored-By: <model> <noreply@anthropic.com>`), the
// AI writing convention the executors read exempts, matched exactly (`real-executors.source.ts`).
export const AI_COAUTHOR_EMAIL = 'noreply@anthropic.com'

// One of the allowed markers, as parsed off a commit message.
export type AiContributionValue = (typeof AI_CONTRIBUTION_VALUES)[number]

// The one place the trailer's line shape is spelled: the trailer must be its own line (`^` anchored,
// multiline-applied) so a mention in prose can't satisfy it; spaces or tabs after the colon are
// tolerated; `\b` stops `ai-auto` matching `ai-automatic`. Both patterns below are built from it, so
// the tagging check and the protected-branch refusal cannot disagree about the format. The strings it
// returns are what the hook and the CI jobs mirror, byte for byte.
function trailerLinePattern(value: string): string {
  return `^AI-Contribution:[ \\t]*${value}\\b`
}

export const AI_CONTRIBUTION_TRAILER_PATTERN = trailerLinePattern(
  `(${AI_CONTRIBUTION_VALUES.join('|')})`,
)

// Compiled once. Neither carries the `g` or `y` flag, so `exec` keeps no `lastIndex` state between
// calls and sharing them is safe.
const TRAILER_IN_MESSAGE = new RegExp(AI_CONTRIBUTION_TRAILER_PATTERN, 'm')
const TRAILER_IN_LINE = new RegExp(AI_CONTRIBUTION_TRAILER_PATTERN)

// The captured value, checked against the allowed set rather than asserted into the union: the
// capture is one of the values only because the pattern says so today, and a loosened pattern must
// read as "no valid trailer", never as a value outside the union.
function contributionValue(captured: string | undefined): AiContributionValue | undefined {
  return AI_CONTRIBUTION_VALUES.find((v) => v === captured)
}

// The exact string for GitLab's push-rule `commit_message_regex` (Go RE2). `(?m)` makes `^` match at
// each line start, which is required because the trailer sits below the subject/body, never on line 1.
/** @public test-support: imported by ai-contribution-rule.spec.ts */
export function gitlabCommitMessageRegex(): string {
  return `(?m)${AI_CONTRIBUTION_TRAILER_PATTERN}`
}

// The trailer's value when the message carries a valid `AI-Contribution` line, else `undefined`. The
// single parser the boolean tag check (KPI #2) and the AI-contribution-rate KPI (#1) both build on, so
// "is it tagged" and "which marker" can never disagree on the same commit.
//
// First match ANYWHERE in the message, on purpose: this is the authoritative reader, and git's
// last-paragraph reading is the incomplete one (accepted decision
// docs/superpowers/specs/2026-09-16-ai-contribution-trailer-readers.md). Only the station-4 upgrade
// read takes the stricter block below, because a `Reviewed-By` read from anywhere could be forged
// through a squash subject.
export function aiContributionTrailerValue(message: string): AiContributionValue | undefined {
  return contributionValue(TRAILER_IN_MESSAGE.exec(message)?.[1])
}

// A text's paragraphs, each as its lines. Lines are split on `\n` (a `\r` before it is dropped) and
// nothing else: U+2028/U+2029 are line breaks to a JS multiline `^` but not to git, so they stay
// inside a line here. A paragraph ends at a line that is empty or holds only spaces and tabs, which
// is git's own notion of a blank line.
function paragraphs(text: string): string[][] {
  const out: string[][] = []
  let current: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*$/.test(line)) {
      if (current.length > 0) out.push(current)
      current = []
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) out.push(current)
  return out
}

// The stricter reading, for the signed-upgrade reads only (`readUpgrade`, `mrProvenanceRecord`):
// there the trailer pair is a claim that a named person reviewed the change, and it is taken from the
// trailer block alone, the way git finds it, so no line above that block can supply it.

// The last paragraph of a text with no subject line, such as a merge request description.
export function lastParagraphLines(text: string): string[] {
  return paragraphs(text).at(-1) ?? []
}

// A commit message's trailer block as `git interpret-trailers --parse` finds it: the LAST paragraph,
// and never the first, which is the subject.
export function commitTrailerLines(message: string): string[] {
  const all = paragraphs(message)
  return all.length > 1 ? (all.at(-1) ?? []) : []
}

// The `AI-Contribution` value among the given trailer lines, else `undefined`. Each line is matched
// on its own, without the multiline flag, so no character inside a line can start a new one.
export function aiContributionTrailerIn(lines: readonly string[]): AiContributionValue | undefined {
  for (const line of lines) {
    const value = contributionValue(TRAILER_IN_LINE.exec(line)?.[1])
    if (value) return value
  }
  return undefined
}

// True when the message carries a valid trailer line. The local mirror of the push rule (used to test
// the pattern and available to any in-app check that wants the same verdict).
export function matchesAiContributionTrailer(message: string): boolean {
  return aiContributionTrailerValue(message) !== undefined
}

// The one value branch-management.md refuses on a protected branch (`develop`, `main`, `master`,
// `release/*`): raw, unreviewed agent output. `human` and `ai-reviewed` both mean a person looked at
// the change; this one means nobody has, which is exactly what a protected branch must not accept.
// Mirrored into the shell hook as `REFUSED_VALUE_RE`.
export const PROTECTED_BRANCH_REFUSED_VALUE: AiContributionValue = 'ai-auto'

// The regex the pre-receive hook mirrors as `REFUSED_VALUE_RE`: does this commit message carry the
// refused value's trailer line? Anchored to a line start, like `AI_CONTRIBUTION_TRAILER_PATTERN`, so a
// prose mention of the value can't trip it.
/** @public test-support: imported by ai-contribution-rule.spec.ts */
export function protectedBranchRefusalPattern(): string {
  return trailerLinePattern(PROTECTED_BRANCH_REFUSED_VALUE)
}
