import { htmlToMarkdown } from './html-to-markdown'

describe('htmlToMarkdown', () => {
  it('maps headings h1–h6 to # … ######', () => {
    expect(htmlToMarkdown('<h1>Title</h1>')).toBe('# Title')
    expect(htmlToMarkdown('<h2>Sub</h2>')).toBe('## Sub')
    expect(htmlToMarkdown('<h6>Deep</h6>')).toBe('###### Deep')
  })

  it('keeps headings as block boundaries so chunking can split on them', () => {
    const md = htmlToMarkdown('<h2>One</h2><p>body a</p><h2>Two</h2><p>body b</p>')
    expect(md).toBe('## One\n\nbody a\n\n## Two\n\nbody b')
  })

  it('renders unordered list items as dashes', () => {
    expect(htmlToMarkdown('<ul><li>a</li><li>b</li></ul>')).toBe('- a\n- b')
  })

  it('renders links as [text](href)', () => {
    expect(htmlToMarkdown('<p>see <a href="https://x/y">here</a></p>')).toBe(
      'see [here](https://x/y)',
    )
  })

  it('renders inline code and code blocks', () => {
    expect(htmlToMarkdown('<p>run <code>npm i</code></p>')).toBe('run `npm i`')
    expect(htmlToMarkdown('<pre>line1\nline2</pre>')).toBe('```\nline1\nline2\n```')
  })

  it('decodes common HTML entities', () => {
    expect(htmlToMarkdown('<p>a &amp; b &lt;c&gt; &nbsp;d</p>')).toBe('a & b <c>  d')
  })

  it('strips unknown tags to their text and drops script/style', () => {
    expect(htmlToMarkdown('<div><span>x</span> <strong>y</strong></div>')).toBe('x y')
    expect(htmlToMarkdown('<p>keep</p><script>evil()</script>')).toBe('keep')
  })

  it('decodes numeric entities without throwing on out-of-range code points', () => {
    // String.fromCodePoint throws RangeError above U+10FFFF and for a non-integer. The HTML comes
    // from external article bodies, so a single malformed entity used to abort the whole ingest.
    expect(htmlToMarkdown('<p>&#65;</p>')).toBe('A')
    expect(htmlToMarkdown('<p>a&#1114112;b</p>')).toBe('a&#1114112;b')
    expect(htmlToMarkdown('<p>a&#99999999999999999999;b</p>')).toBe('a&#99999999999999999999;b')
    expect(htmlToMarkdown('<p>a&#55296;b</p>')).toBe('a&#55296;b')
  })

  it('decodes hexadecimal numeric entities', () => {
    expect(htmlToMarkdown('<p>&#x41;&#X42;</p>')).toBe('AB')
    expect(htmlToMarkdown('<p>a&#x110000;b</p>')).toBe('a&#x110000;b')
  })

  it('drops link targets whose scheme is not a safe one, keeping the text', () => {
    expect(htmlToMarkdown('<a href="javascript:alert(1)">click</a>')).toBe('click')
    expect(htmlToMarkdown('<a href="vbscript:evil">click</a>')).toBe('click')
    expect(htmlToMarkdown('<a href="data:text/html,<script>x</script>">click</a>')).toBe('click')
    expect(htmlToMarkdown('<a href="  JAVASCRIPT:alert(1)">click</a>')).toBe('click')
  })

  it('keeps safe schemes and scheme-less targets', () => {
    expect(htmlToMarkdown('<a href="https://x/y">a</a>')).toBe('[a](https://x/y)')
    expect(htmlToMarkdown('<a href="mailto:a@b.c">a</a>')).toBe('[a](mailto:a@b.c)')
    expect(htmlToMarkdown('<a href="/kb/page">a</a>')).toBe('[a](/kb/page)')
    expect(htmlToMarkdown('<a href="#anchor">a</a>')).toBe('[a](#anchor)')
  })

  it('escapes parentheses and whitespace in a link target so it cannot break out of the syntax', () => {
    expect(htmlToMarkdown('<a href="https://x/a(b)c">t</a>')).toBe('[t](https://x/a%28b%29c)')
    expect(htmlToMarkdown('<a href="https://x/a b">t</a>')).toBe('[t](https://x/a%20b)')
  })
})
