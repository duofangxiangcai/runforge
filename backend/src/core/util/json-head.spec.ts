import { parseJsonHead } from './json-head'

describe('parseJsonHead', () => {
  it('reads a whole JSON text as JSON.parse does', () => {
    expect(parseJsonHead('{"a": [1, 2], "b": "x"}')).toEqual({ a: [1, 2], b: 'x' })
  })

  it('keeps every member the head holds whole and drops the one it cuts', () => {
    expect(parseJsonHead('{"a": 1, "b": [1, 2, 3')).toEqual({ a: 1, b: [1, 2] })
    expect(parseJsonHead('{"a": {"b": 1}, "c": 12')).toEqual({ a: { b: 1 } })
    expect(parseJsonHead('{"a": 1, "ke')).toEqual({ a: 1 })
  })

  it('keeps a string value it cuts into, up to the cut', () => {
    expect(parseJsonHead('{"a": [{"f": "src/app/x.sp')).toEqual({ a: [{ f: 'src/app/x.sp' }] })
    expect(parseJsonHead('["one", "tw')).toEqual(['one', 'tw'])
  })

  it('drops an escape the cut splits instead of misreading it', () => {
    expect(parseJsonHead('{"a": "x\\')).toEqual({ a: 'x' })
    expect(parseJsonHead('{"a": "x\\u00')).toEqual({ a: 'x' })
    expect(parseJsonHead('{"a": "x\\\\')).toEqual({ a: 'x\\' })
    expect(parseJsonHead('{"a": "q\\"{[,')).toEqual({ a: 'q"{[,' })
  })

  it('answers null for a head that holds nothing', () => {
    expect(parseJsonHead('')).toBeNull()
    expect(parseJsonHead('tru')).toBeNull()
  })
})
