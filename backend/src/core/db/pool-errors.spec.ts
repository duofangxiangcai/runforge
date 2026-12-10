import { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { guardPoolErrors } from './pool-errors'

// L-0169: pg-pool removes its own 'error' listener from a client while it is checked out, so a
// borrowed client whose socket died emitted an unhandled 'error' and Node ended the process.
describe('guardPoolErrors', () => {
  function guardedPool(): EventEmitter {
    const pool = new EventEmitter()
    guardPoolErrors(pool as unknown as Pool, 'test pool')
    return pool
  }

  it('gives every new connection a listener, so a checked-out client losing its socket does not throw', () => {
    const pool = guardedPool()
    const client = new EventEmitter()
    pool.emit('connect', client)
    expect(() =>
      client.emit('error', new Error('Connection terminated unexpectedly')),
    ).not.toThrow()
  })

  it('keeps an idle client dying, which the pool re-emits, from throwing', () => {
    const pool = guardedPool()
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow()
  })
})
