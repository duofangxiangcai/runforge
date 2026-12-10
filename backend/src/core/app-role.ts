import {
  CanActivate,
  HttpException,
  HttpStatus,
  Injectable,
  type ExecutionContext,
} from '@nestjs/common'

/**
 * `APP_ROLE` selects what one process runs (design record 2026-10-10-backend-api-worker-split,
 * sections 1 to 3). `all` is today's behaviour. This file is the one place that answers "does this
 * role run background work X"; modules ask here and never read the variable themselves.
 */
export type AppRole = 'all' | 'api' | 'worker'

const ROLES: ReadonlySet<string> = new Set(['all', 'api', 'worker'])

/**
 * Unset or empty means `all`. Anything else must match exactly: no trimming, no case folding. A
 * misspelt `worker` that fell back to `all` would run every timer twice.
 */
export function parseAppRole(raw: string | undefined): AppRole {
  if (raw === undefined || raw === '') return 'all'
  if (!ROLES.has(raw)) {
    throw new Error(`APP_ROLE must be one of all, api, worker; got "${raw}"`)
  }
  return raw as AppRole
}

/** The role of this process. Read per call so a spec can set the variable; `main.ts` validates it first. */
export function appRole(env: NodeJS.ProcessEnv = process.env): AppRole {
  return parseAppRole(env.APP_ROLE)
}

/**
 * Every timer, the sweep and its wake-up, and the boot seeds and backfills (all but DDL).
 * Run by `all` and `worker`, not by `api`.
 */
export function runsWorkerDrivers(env: NodeJS.ProcessEnv = process.env): boolean {
  return appRole(env) !== 'api'
}

/** The routes that must stay on one process (artifact upload, MCP, terminals, webhooks). */
export function ownsWorkerRoutes(env: NodeJS.ProcessEnv = process.env): boolean {
  return appRole(env) !== 'api'
}

/** Answers 503 `{ code: 'wrong_role', owner: 'worker' }` in `api`; a no-op in `all` and `worker`. */
@Injectable()
export class WorkerRoutesGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    if (ownsWorkerRoutes()) return true
    throw new HttpException({ code: 'wrong_role', owner: 'worker' }, HttpStatus.SERVICE_UNAVAILABLE)
  }
}
