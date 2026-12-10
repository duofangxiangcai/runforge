import { describe, expect, it } from 'vitest'
import { isLifecycleLocked } from './lifecycle'

describe('relay lifecycle — lock', () => {
  it('locks the requirement core once past Open', () => {
    expect(isLifecycleLocked('Open')).toBe(false)
    expect(isLifecycleLocked('Accepted')).toBe(true)
    expect(isLifecycleLocked('In Dev')).toBe(true)
    expect(isLifecycleLocked('Done')).toBe(true)
  })
})
