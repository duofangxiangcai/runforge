import { randomUUID } from 'node:crypto'
import { resolveRequestId } from './request-id'

describe('resolveRequestId', () => {
  it('keeps a valid UUID v4', () => {
    const id = randomUUID()
    expect(resolveRequestId(id)).toBe(id)
  })

  it.each([
    ['undefined', undefined],
    ['short', 'abc'],
    ['10k chars', 'a'.repeat(10_000)],
    ['newline injection', `${randomUUID()}\nX`],
    ['array', [randomUUID()]],
  ])('replaces %s with a fresh UUID', (_n, input) => {
    const id = resolveRequestId(input as string | string[] | undefined)
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(id).not.toBe(input)
  })
})
