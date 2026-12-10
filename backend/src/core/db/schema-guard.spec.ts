import { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { assertSafeSchema, pinSearchPath, searchPathSql } from './schema-guard'

class FakePool extends EventEmitter {}

function fakeClient(query: () => Promise<unknown>) {
  return { query: jest.fn(query), end: jest.fn(() => Promise.resolve()) }
}

const flush = () => new Promise<void>((r) => setImmediate(r))

describe('schema guard', () => {
  it('accepts a plain identifier and refuses anything else', () => {
    expect(assertSafeSchema('app')).toBe('app')
    for (const bad of ['', '1app', 'a-b', 'a"b', 'a; drop table x', 'a b']) {
      expect(() => assertSafeSchema(bad)).toThrow(/plain SQL identifier/)
    }
    expect(() => assertSafeSchema('x y', 'KB schema')).toThrow(/Invalid KB schema "x y"/)
  })

  it('builds the pin statement only for a valid identifier', () => {
    expect(searchPathSql('app')).toBe('SET search_path TO "app", public')
    expect(() => searchPathSql('a"b')).toThrow(/Invalid DB_SCHEMA/)
  })

  it('refuses an invalid identifier before registering any hook', () => {
    const pool = new FakePool()
    expect(() => pinSearchPath(pool as unknown as Pool, 'a"b')).toThrow(/Invalid/)
    expect(pool.listenerCount('connect')).toBe(0)
  })

  it('pins search_path on a new connection', async () => {
    const pool = new FakePool()
    pinSearchPath(pool as unknown as Pool, 'app')
    const client = fakeClient(() => Promise.resolve({}))
    pool.emit('connect', client)
    await flush()
    expect(client.query).toHaveBeenCalledWith('SET search_path TO "app", public')
    expect(client.end).not.toHaveBeenCalled()
  })

  it('does not raise an unhandled rejection when the SET fails, and closes the client', async () => {
    const pool = new FakePool()
    pinSearchPath(pool as unknown as Pool, 'app')
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const client = fakeClient(() => Promise.reject(new Error('Connection terminated')))
      pool.emit('connect', client)
      await flush()
      await flush()
      expect(unhandled).not.toHaveBeenCalled()
      expect(client.end).toHaveBeenCalledTimes(1)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('survives a client whose end() also rejects', async () => {
    const pool = new FakePool()
    pinSearchPath(pool as unknown as Pool, 'app')
    const unhandled = jest.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const client = {
        query: jest.fn(() => Promise.reject(new Error('dropped'))),
        end: jest.fn(() => Promise.reject(new Error('already closed'))),
      }
      pool.emit('connect', client)
      await flush()
      await flush()
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
