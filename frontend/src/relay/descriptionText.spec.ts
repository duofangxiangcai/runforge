import { describe, expect, it } from 'vitest'
import { descriptionText } from './descriptionText'

describe('descriptionText', () => {
  it('turns block ends into line breaks and drops every other tag', () => {
    expect(descriptionText('<p>One</p><p>Two<br>three</p>')).toBe('One\nTwo\nthree')
  })

  it('decodes the entities a rich-text editor writes', () => {
    expect(descriptionText('a&nbsp;&lt;b&gt; &amp; c')).toBe('a <b> & c')
  })

  it('decodes an escaped entity once, to the text it shows', () => {
    expect(descriptionText('Use &amp;lt;br&amp;gt; tags')).toBe('Use &lt;br&gt; tags')
  })

  it('keeps at most one blank line and trims the ends', () => {
    expect(descriptionText('\n<p>a</p>\n\n\n<p>b</p>\n')).toBe('a\n\nb')
  })

  it('reads nothing as empty', () => {
    expect(descriptionText(undefined)).toBe('')
    expect(descriptionText('')).toBe('')
  })
})
