import { renderTicketBody } from './ticket-body'

describe('renderTicketBody', () => {
  it('puts the subject first, then the description as plain text', () => {
    expect(renderTicketBody('Add a health endpoint', '<p>It should return 200.</p>')).toBe(
      'Add a health endpoint\n\nIt should return 200.',
    )
  })

  it('turns block ends and <br> into line breaks instead of gluing words together', () => {
    expect(renderTicketBody('S', '<p>one</p><p>two</p><ul><li>a</li><li>b</li></ul>')).toBe(
      'S\n\none\n\ntwo\n\na\nb',
    )
    expect(renderTicketBody('S', 'one<br>two<br/>three')).toBe('S\n\none\ntwo\nthree')
  })

  it('drops script and style content entirely, not just their tags', () => {
    expect(
      renderTicketBody('S', '<style>p{color:red}</style><p>kept</p><script>evil()</script>'),
    ).toBe('S\n\nkept')
  })

  it('decodes the entities ERPNext stores rich text with', () => {
    expect(
      renderTicketBody('S', '<p>a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;&nbsp;f</p>'),
    ).toBe('S\n\na & b <c> "d" \'e\' f')
  })

  it('collapses the blank-line runs a WYSIWYG editor leaves behind', () => {
    expect(renderTicketBody('S', '<p>a</p><p></p><p></p><p></p><p>b</p>')).toBe('S\n\na\n\nb')
  })

  it('is the subject alone when the ticket has no description', () => {
    expect(renderTicketBody('S', '')).toBe('S')
    expect(renderTicketBody('S', '<p></p>')).toBe('S')
  })
})
