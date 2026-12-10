import { BadRequestException } from '@nestjs/common'
import type { RelayStatus } from './relay-contract'

// Where a ticket's work goes (design record 2026-11-04, §5.1): a repository, or a workbench project
// with one of its version lines. These three fields decide which run the intake starts and where,
// so they are checked on every create and update, whatever the client, and they are locked once the
// ticket leaves Open: the intake keys its run on them, and a value changed after intake would start
// a second run beside the first (`workflow/triggers/sweep-intake.ts`).

export interface TicketRouting {
  repo: string
  project: string
  line: string
}

export type RoutingPatch = Partial<TicketRouting>

const ROUTING_FIELDS = ['repo', 'project', 'line'] as const

// ERPNext Data fields hold 140 characters; a line name is at most 64 (`project-repository-set.ts`).
export const TICKET_PROJECT_MAX = 140
export const TICKET_LINE_MAX = 64

// Only `Open` leaves the routing editable, as the requirement core (`frontend/src/relay/lifecycle.ts`).
const UNLOCKED: ReadonlySet<RelayStatus> = new Set<RelayStatus>(['Open'])

// A field the body itself names: an own property, so a body whose prototype carries one names
// nothing (the body is client JSON).
const named = (body: Record<string, unknown>, f: (typeof ROUTING_FIELDS)[number]): unknown =>
  Object.hasOwn(body, f) ? body[f] : undefined

/** Whether a create body or patch names any of the routing fields. */
export function touchesRouting(body: Record<string, unknown>): boolean {
  return ROUTING_FIELDS.some((f) => named(body, f) !== undefined)
}

/** The routing fields a body names, each a string; anything else there is refused. */
export function routingPatchOf(body: Record<string, unknown>): RoutingPatch {
  const out: RoutingPatch = {}
  for (const f of ROUTING_FIELDS) {
    const v = named(body, f)
    if (v === undefined) continue
    if (typeof v !== 'string') throw new BadRequestException(`${f} must be a string`)
    out[f] = v
  }
  return out
}

/** The project key and line fit the fields that store them. */
export function assertRoutingShape(patch: RoutingPatch): void {
  if (patch.project !== undefined && patch.project.trim().length > TICKET_PROJECT_MAX) {
    throw new BadRequestException(`project is at most ${TICKET_PROJECT_MAX} characters`)
  }
  if (patch.line !== undefined && patch.line.trim().length > TICKET_LINE_MAX) {
    throw new BadRequestException(`line is at most ${TICKET_LINE_MAX} characters`)
  }
}

/** The stored routing with the patch applied, every value trimmed. */
export function mergedRouting(stored: TicketRouting, patch: RoutingPatch): TicketRouting {
  return {
    repo: (patch.repo ?? stored.repo).trim(),
    project: (patch.project ?? stored.project).trim(),
    line: (patch.line ?? stored.line).trim(),
  }
}

/** A ticket names a workbench project or a repository, never both; a line needs a project. */
export function assertOneTarget(r: TicketRouting): void {
  if (r.project !== '' && r.repo !== '') {
    throw new BadRequestException(
      'a ticket names a workbench project or a repository, never both ' +
        `(project ${r.project}, repository ${r.repo})`,
    )
  }
  if (r.line !== '' && r.project === '') {
    throw new BadRequestException(`a line needs a workbench project (line ${r.line})`)
  }
}

/** The routing fields the patch would change, compared trimmed with the stored values. */
export function routingChanges(
  stored: TicketRouting,
  patch: RoutingPatch,
): (keyof TicketRouting)[] {
  return ROUTING_FIELDS.filter(
    (f) => patch[f] !== undefined && patch[f]!.trim() !== stored[f].trim(),
  )
}

/**
 * The lifecycle lock as a backend rule (§5.1): a ticket that is no longer Open keeps its repository,
 * project and line. Resending the stored values is no change and passes.
 */
export function assertRoutingUnlocked(
  status: RelayStatus,
  stored: TicketRouting,
  patch: RoutingPatch,
): void {
  if (UNLOCKED.has(status)) return
  const changed = routingChanges(stored, patch)
  if (changed.length === 0) return
  throw new BadRequestException(
    `the ticket is ${status}: its ${changed.join(', ')} can no longer change ` +
      '(only an Open ticket can be re-routed; open a new ticket instead)',
  )
}

/** One workbench project as the ticket form and the checks see it. */
export interface TicketProject {
  key: string
  name: string
  // Whether this deployment takes tickets naming the project (`project.intake`, §5.3).
  intake: boolean
  // The project's version lines, the default line first.
  lines: { line: string; label: string }[]
}

/** The workbench projects of this deployment, for the ticket checks and the form's picker. */
export interface TicketProjectCatalog {
  // The active project with exactly this key, `null` when there is none.
  find(key: string): Promise<TicketProject | null>
  // The active projects with intake on, the ones the ticket form offers. Optional for a test double.
  listIntake?(): Promise<TicketProject[]>
}

export const TICKET_PROJECT_CATALOG = Symbol('TICKET_PROJECT_CATALOG')

/**
 * The project a ticket names exists here, takes tickets, and the line is one of its lines, required
 * when it has more than one (D6). No catalog wired: the shape checks above are all there is.
 */
export async function assertProjectRouting(
  catalog: TicketProjectCatalog | null,
  r: TicketRouting,
): Promise<void> {
  if (r.project === '' || !catalog) return
  const project = await catalog.find(r.project)
  if (!project) {
    throw new BadRequestException(`there is no active workbench project "${r.project}"`)
  }
  if (!project.intake) {
    throw new BadRequestException(
      `workbench project ${project.key} takes no tickets on this deployment (intake is off)`,
    )
  }
  const names = project.lines.map((l) => l.line)
  if (r.line !== '') {
    if (!names.includes(r.line)) {
      throw new BadRequestException(
        `${r.line} is not a line of workbench project ${project.key} (its lines: ${names.join(', ')})`,
      )
    }
    return
  }
  if (names.length > 1) {
    throw new BadRequestException(
      `workbench project ${project.key} has more than one line; name one (${names.join(', ')})`,
    )
  }
}
