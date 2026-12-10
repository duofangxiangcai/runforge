import type { Role } from '../users/user.model'

// Domain types for the project tenant layer (DESIGN 2026-06-17-projects-membership). A project is a
// cross-border workspace; project_member is the user↔project grant that gates who sees the project's
// morning report (phase 2).
export interface Project {
  id: number
  key: string
  name: string
  description: string
  status: 'active' | 'archived'
  createdAt: string // ISO
  createdBy: string
}

export type ProjectInput = Pick<Project, 'key' | 'name' | 'description'>

// What a copy of a project is given (addendum 2026-11-05, E7): the rest comes from the source.
export type ProjectCopyInput = Pick<Project, 'key' | 'name'>

// A copy as made: the new project, and the read repositories it took from the source, which the
// audit row names (design record 2026-11-04, §6.4).
export interface ProjectCopy {
  project: Project
  readRepositories: string[]
}

// What an update may change: the key is immutable (design record 2026-11-04, §4.1).
export type ProjectUpdate = Pick<Project, 'name' | 'description'>

// A member row joined with its user, so the front end can render name/email/role directly.
export interface ProjectMember {
  projectId: number
  userId: number
  name: string
  email: string
  // The member's directory role, the same open string as `User.role` (see `Role` for the known
  // values and why it is not a closed union).
  role: Role
  addedAt: string // ISO
  addedBy: string
}
