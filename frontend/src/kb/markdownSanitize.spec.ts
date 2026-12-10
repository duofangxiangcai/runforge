import { describe, expect, it } from 'vitest'
import { sanitizeMarkdownHtml } from './markdownSanitize'

// Task 1.6 (security · critical) round 2, Finding 2: `DOMPurify.addHook` must run once, not once per
// `KbDocRenderer` mount. Pulling it into this module and relying on ES module singleton semantics
// (this file's top-level code runs exactly once, on first import, however many times a consumer
// imports/mounts) is the fix; these tests exercise the exported function's behaviour, which is what a
// caller actually depends on regardless of how the hook got registered.
describe('sanitizeMarkdownHtml', () => {
  it('drops an event handler and a <script> element', () => {
    const html = sanitizeMarkdownHtml(
      '<h1>Title</h1><img src=x onerror="alert(1)"><script>alert(2)</script>',
    )
    expect(html).not.toMatch(/onerror=|<script/i)
    expect(html).toContain('Title')
  })

  it('drops a javascript: href', () => {
    const html = sanitizeMarkdownHtml('<a href="javascript:alert(1)">click</a>')
    expect(html).not.toMatch(/javascript:/i)
  })

  it('drops a data: src, including on repeated calls (the hook is registered once, not skipped after the first call)', () => {
    for (let i = 0; i < 3; i++) {
      const html = sanitizeMarkdownHtml('<img src="data:text/html;base64,AAAA" alt="x">')
      expect(html).not.toMatch(/data:/i)
    }
  })

  it('keeps ordinary Markdown-shaped HTML intact', () => {
    const html = sanitizeMarkdownHtml(
      '<h1>Heading</h1><p><strong>bold</strong> and <em>italic</em> and ' +
        '<a href="https://example.com/docs">a link</a> and <img src="https://example.com/pic.png" alt="alt"></p>' +
        '<table><tr><th>A</th></tr><tr><td>1</td></tr></table>' +
        '<pre><code class="language-js">const x = 1</code></pre>',
    )
    expect(html).toContain('<h1>Heading</h1>')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>italic</em>')
    expect(html).toContain('href="https://example.com/docs"')
    expect(html).toContain('src="https://example.com/pic.png"')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>A</th>')
    expect(html).toContain('<td>1</td>')
    expect(html).toContain('<pre><code')
    expect(html).toContain('const x = 1')
  })
})
