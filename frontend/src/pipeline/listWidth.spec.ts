import { describe, expect, it } from 'vitest'
import {
  DETAIL_MIN,
  LIST_DEFAULT,
  LIST_MAX,
  LIST_MIN,
  clampListWidth,
  maxListWidth,
  readListWidth,
  saveListWidth,
} from './listWidth'

describe('maxListWidth', () => {
  it('leaves the details their minimum, within the list bounds', () => {
    expect(maxListWidth(1400)).toBe(LIST_MAX)
    expect(maxListWidth(1000)).toBe(1000 - DETAIL_MIN)
    expect(maxListWidth(500)).toBe(LIST_MIN)
  })
})

describe('clampListWidth', () => {
  it('keeps a width between the minimum and what the window allows', () => {
    expect(clampListWidth(100, 1400)).toBe(LIST_MIN)
    expect(clampListWidth(900, 1400)).toBe(LIST_MAX)
    expect(clampListWidth(700, 1000)).toBe(1000 - DETAIL_MIN)
    expect(clampListWidth(480.6, 1400)).toBe(481)
  })

  it('reads a width that is no number as the default', () => {
    expect(clampListWidth(Number.NaN, 1400)).toBe(LIST_DEFAULT)
  })
})

describe('readListWidth and saveListWidth', () => {
  it('keeps the width for the next visit', () => {
    const kept = new Map<string, string>()
    const storage = {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
    }
    expect(readListWidth(storage)).toBe(LIST_DEFAULT)
    saveListWidth(storage, 512.4)
    expect(readListWidth(storage)).toBe(512)
  })

  it('starts at the default when storage is missing, broken or holds nonsense', () => {
    expect(readListWidth(null)).toBe(LIST_DEFAULT)
    expect(
      readListWidth({
        getItem: () => {
          throw new Error('blocked')
        },
      }),
    ).toBe(LIST_DEFAULT)
    expect(readListWidth({ getItem: () => 'wide' })).toBe(LIST_DEFAULT)
  })

  it('keeps nothing, silently, where storage refuses', () => {
    expect(() =>
      saveListWidth(
        {
          setItem: () => {
            throw new Error('quota')
          },
        },
        500,
      ),
    ).not.toThrow()
  })
})
