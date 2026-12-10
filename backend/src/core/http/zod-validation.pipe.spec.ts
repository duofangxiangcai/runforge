import { BadRequestException } from '@nestjs/common'
import { z } from 'zod'
import { parseBody, queryParam } from './zod-validation.pipe'

describe('parseBody', () => {
  const schema = z.object({ name: z.string(), age: z.number().optional() })

  it('returns the parsed value on a valid body', () => {
    expect(parseBody(schema, { name: 'wang', age: 5 })).toEqual({ name: 'wang', age: 5 })
  })

  it('strips unknown keys rather than rejecting them', () => {
    expect(parseBody(schema, { name: 'wang', extra: 1 })).toEqual({ name: 'wang' })
  })

  it('raises a 400, not a 500, naming the field and not echoing the value', () => {
    let caught: BadRequestException | undefined
    try {
      parseBody(schema, { name: 123 })
    } catch (e) {
      caught = e as BadRequestException
    }
    expect(caught).toBeInstanceOf(BadRequestException)
    expect(caught?.message).toContain('name')
    expect(caught?.message).not.toContain('123')
  })

  it('names the body itself when the body is missing entirely', () => {
    expect(() => parseBody(schema, undefined)).toThrow('(body)')
  })

  it('names a nested field by its dotted path', () => {
    const nested = z.object({ a: z.object({ b: z.string() }) })
    expect(() => parseBody(nested, { a: { b: 1 } })).toThrow('a.b')
  })
})

// A value read with `@Query('name')` carries no path of its own, so a refusal of it would read
// `(body): ...`. `queryParam` names the key instead, the shape every other refusal has.
describe('queryParam', () => {
  const hours = queryParam(
    'hours',
    z
      .string({ error: 'must be given once' })
      .regex(/^[0-9]+$/, { error: 'must be a whole number' })
      .optional(),
  )

  it('answers what the wrapped schema answers', () => {
    expect(parseBody(hours, '12')).toBe('12')
    expect(parseBody(hours, undefined)).toBeUndefined()
  })

  it('names the parameter in a refusal, not the body and not the value', () => {
    expect(() => parseBody(hours, '1a')).toThrow(BadRequestException)
    expect(() => parseBody(hours, '1a')).toThrow(/^hours: must be a whole number$/)
    expect(() => parseBody(hours, ['1', '2'])).toThrow(/^hours: must be given once$/)
  })

  it('keeps a nested path below the parameter name', () => {
    const ids = queryParam('ids', z.array(z.string()))
    expect(() => parseBody(ids, ['a', 1])).toThrow(/^ids\.1: /)
  })
})
