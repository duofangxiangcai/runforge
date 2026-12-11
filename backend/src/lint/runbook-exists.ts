// HLT §8 "runbook lint": every AlertCause has a routing row with a runbook URL, the file exists under
// docs/runbooks/, and the section the URL names exists in it; `outage` and `objective-breached` need a section for
// every subject / objective that can be raised; no runbook file is orphaned.
// Run from backend/ with required env/DB: npx ts-node --transpile-only src/lint/runbook-exists.ts   (exit 1 on a violation)
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ALERT_CAUSES } from '../edges/hlt/alert-causes'

const ROOT = join(__dirname, '..', '..', '..')
const DIR = join(ROOT, 'docs', 'runbooks')

// Subjects an outage window can be opened for (EXT Subject + HLT OutageSubject) and the objectives HLT evaluates (§4.5).
export const OUTAGE_SUBJECTS = [
  'gitlab-read',
  'gitlab-write',
  'gitlab-git',
  'ticket:erpnext',
  'ticket:jira',
  'ticket:internal',
  'deploy',
  'wiki',
  'cluster',
  'registry',
  'notify',
  'database',
  'provider',
]
export const OBJECTIVES = ['crash-ready', 'Q-001', 'Q-004', 'Q-017', 'Q-019', 'alert-delivery']

// GitHub-style slug, with ':' dropped so `ticket:jira` and a heading "ticket:jira" agree.
const slug = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-')

function headings(file: string): Set<string> {
  return new Set(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => /^#{1,6} /.test(l))
      .map((l) => slug(l.replace(/^#+ /, ''))),
  )
}

export function runbookViolations(): string[] {
  const bad: string[] = []
  const used = new Set<string>()
  const need = (file: string, anchor: string | null, why: string): void => {
    const path = join(DIR, file)
    used.add(file)
    if (!existsSync(path)) return void bad.push(`${why}: docs/runbooks/${file} does not exist`)
    if (anchor && !headings(path).has(slug(anchor)))
      bad.push(`${why}: docs/runbooks/${file} has no section "${anchor}"`)
  }
  for (const [cause, row] of Object.entries(ALERT_CAUSES)) {
    if (!row.audience || !row.runbook) bad.push(`${cause}: no routing row`)
    const [file, anchor] = row.runbook.split('#')
    if (cause === 'outage') OUTAGE_SUBJECTS.forEach((s) => need(file, s, `${cause} subject`))
    else if (cause === 'objective-breached')
      OBJECTIVES.forEach((o) => need(file, o, `${cause} objective`))
    else need(file, anchor ?? null, cause)
  }
  if (existsSync(DIR)) {
    for (const f of readdirSync(DIR))
      if (f.endsWith('.md') && !used.has(f))
        bad.push(`docs/runbooks/${f} is not referenced by any alert cause`)
  }
  return bad
}

if (require.main === module) {
  const bad = runbookViolations()
  if (bad.length) {
    console.error(`runbook lint: ${bad.length} problem(s):\n${bad.join('\n')}`)
    process.exit(1)
  }
  console.log(
    `runbook lint OK: ${Object.keys(ALERT_CAUSES).length} causes, all runbook files and sections exist`,
  )
}
