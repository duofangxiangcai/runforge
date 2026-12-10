import { sameTitle } from './kb-shape'

describe('sameTitle', () => {
  it('copies the text into all three languages', () => {
    expect(sameTitle('x')).toEqual({ de: 'x', en: 'x', zh: 'x' })
  })
})
