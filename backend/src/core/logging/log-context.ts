import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'

/** The correlation fields a logging context carries (spec "Request id and correlation"). */
export interface LogBindings {
  reqId?: string
  runId?: string
  userRef?: string
}

// Our own store, read by the pino `mixin` (pino-options.ts) on every line. A store is a plain
// mutable object: an assign changes it in place, a nested context works on a copy.
const als = new AsyncLocalStorage<LogBindings>()

// Captured at module load, outside any request: running in it leaves every async context
// (ours, and nestjs-pino's request logger with its `reqId` binding), so a tick started from inside
// a request is not logged under that request's id.
const outsideAnyContext = new AsyncResource('log-context-root')

/**
 * Runs `fn` in a nested logging context: a copy of the current bindings plus `bindings`. A `reqId`
 * names a new unit of work (a scheduler tick), so it starts empty and inherits nothing.
 */
export function withLogContext<T>(bindings: LogBindings, fn: () => T): T {
  if (bindings.reqId) {
    return outsideAnyContext.runInAsyncScope(() => als.run({ ...bindings }, fn))
  }
  return als.run({ ...als.getStore(), ...bindings }, fn)
}

/** Adds `bindings` to the current context, for every later line in it. No-op outside any. */
export function assignLogContext(bindings: LogBindings): void {
  const store = als.getStore()
  if (store) Object.assign(store, bindings)
}

/** The current context's bindings, for the pino mixin. */
export function currentLogBindings(): Readonly<LogBindings> | undefined {
  return als.getStore()
}

/** Gives every HTTP request its own, empty context (registered by LoggingModule on all routes). */
export function logContextMiddleware(_req: Request, _res: Response, next: NextFunction): void {
  als.run({}, next)
}

/** A tick's `reqId`: the scheduler's name, so the log page can tell ticks from requests. */
export function newTickId(scheduler: string): string {
  return `${scheduler}:${randomUUID()}`
}
