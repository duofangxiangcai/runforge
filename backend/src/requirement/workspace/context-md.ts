import type { AttachmentRef, RepoRef } from '../requirement.model'

// Every dynamic field spliced into CONTEXT.md may be outside our control — the most direct
// example is git stderr on a failed clone: `redactToken` only scrubs credentials, not newlines
// or backticks; and the content of `remote: ...` lines comes from the remote server, so a
// malicious remote could easily stuff in newlines and a fake `## heading`, blending into a
// document the model reads as authoritative fact. So we sanitize uniformly before rendering:
// fold newlines/control characters into spaces (a forged heading at the start of a line needs an
// actual newline, so folding kills it), then neutralize backticks (otherwise they could open/close
// a code span prematurely).
// U+2028/U+2029 (LINE/PARAGRAPH SEPARATOR) don't fall within the ASCII control character range,
// but in many text-processing and rendering pipelines they're equivalent to a newline — they need
// folding too, otherwise the same attack slips through with a different character.
const CONTROL_CHARS = new RegExp(
  '[' +
    String.fromCodePoint(0) +
    '-' +
    String.fromCodePoint(31) +
    String.fromCodePoint(127) +
    '\u2028\u2029' +
    ']',
  'g',
)

function sanitizeMdField(value: string): string {
  return value.replaceAll(CONTROL_CHARS, ' ').replaceAll('`', "'")
}

// One bullet per repo; a repo that is not ready is listed as unavailable (see renderContextMd).
function renderRepoLine(r: RepoRef): string {
  const slug = sanitizeMdField(r.slug)
  const url = sanitizeMdField(r.url)
  const branch = sanitizeMdField(r.branch)
  if (r.status === 'ready') {
    return `- \`repos/${slug}/\` — ${url} @ \`${branch}\` (shallow clone, depth 1)`
  }
  const error = r.error ? sanitizeMdField(r.error) : null
  return (
    `- \`${slug}\` — ${url} @ \`${branch}\` — **${r.status.toUpperCase()}, not on disk**` +
    `${error ? `: ${error}` : ''}. Do not assume anything about its contents.`
  )
}

// The entry-point map for the workspace. The model reads this first and decides where to dig
// from there — instead of blindly globbing an unfamiliar directory.
//
// A repo that failed **is still listed, and marked as failed**: hide it, and the model will
// assume that part of the code simply doesn't exist, then confidently answer based on an
// incomplete picture of the world. Let it see "I didn't get this part" and it will say so.
export function renderContextMd(repos: RepoRef[], attachments: AttachmentRef[]): string {
  const lines: string[] = [
    '# Workspace context',
    '',
    'This directory is your working directory. Everything the author attached to this requirement',
    'lives here. Read what is relevant before you answer.',
    '',
    '## Repositories',
    '',
  ]

  if (repos.length === 0) {
    lines.push('No repositories attached.', '')
  } else {
    for (const r of repos) lines.push(renderRepoLine(r))
    lines.push('')
  }

  lines.push('## Attachments', '')
  if (attachments.length === 0) {
    lines.push('No attachments.', '')
  } else {
    for (const a of attachments) {
      const filename = sanitizeMdField(a.filename)
      const mime = sanitizeMdField(a.mime)
      lines.push(`- \`attachments/${filename}\` — ${mime}, ${a.size} bytes`)
    }
    lines.push('')
  }

  return lines.join('\n')
}
