import { parseFencedJson } from './fenced-json'

describe('parseFencedJson', () => {
  it('parses bare JSON', () => {
    expect(parseFencedJson('{"a":1}')).toEqual({ a: 1 })
  })

  it('unwraps a json fence and trims around it', () => {
    expect(parseFencedJson('  ```json\n{"a":1}\n```  ')).toEqual({ a: 1 })
  })

  it('accepts an uppercase tag', () => {
    expect(parseFencedJson('```JSON\n[1]\n```')).toEqual([1])
  })

  it('does not unwrap an untagged fence', () => {
    expect(parseFencedJson('```\n{"a":1}\n```')).toBeNull()
  })

  it('returns null for non-JSON', () => {
    expect(parseFencedJson('not json')).toBeNull()
  })
})
