import { draftTranslation } from './ticket-translation'

describe('draftTranslation', () => {
  it('keeps the typed text for a draft key that names an Object.prototype member', () => {
    const items = [
      { key: 'constructor', text: 'typed' },
      { key: 'title', text: 'Titel' },
    ]
    expect(draftTranslation(items, { title: 'Title' })).toEqual({
      constructor: 'typed',
      title: 'Title',
    })
  })
})
