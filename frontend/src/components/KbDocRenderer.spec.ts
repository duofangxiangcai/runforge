import { describe, expect, it, vi } from 'vitest'
import { marked } from 'marked'
import { mount } from '@vue/test-utils'
import KbDocRenderer from './KbDocRenderer.vue'

// Task 1.6 (security · critical): `KnowledgeView.vue` feeds this component a KB doc's AI translation
// (`kb.translations[lang]?.body`), which is model output and therefore prompt-influenceable. `marked`
// passes raw inline HTML through unchanged, so an unsanitised `markdownHtml` becomes stored XSS via
// `v-html`. `markdownHtml` now runs its output through DOMPurify before it reaches the template.
describe('KbDocRenderer', () => {
  it('does not render a script or an event handler smuggled through a translated body', () => {
    const wrapper = mount(KbDocRenderer, {
      props: { body: '# Title\n\n<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>' },
    })
    expect(wrapper.html()).not.toMatch(/onerror=|<script/i)
    expect(wrapper.html()).toContain('Title')
  })

  it('strips a javascript: link href', () => {
    const wrapper = mount(KbDocRenderer, {
      props: { body: '[click me](javascript:alert(1))' },
    })
    expect(wrapper.html()).not.toMatch(/javascript:/i)
  })

  it('strips a data: image src', () => {
    const wrapper = mount(KbDocRenderer, {
      props: { body: '![x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)' },
    })
    expect(wrapper.html()).not.toMatch(/data:/i)
  })

  it('strips an inline <style> block', () => {
    const wrapper = mount(KbDocRenderer, {
      props: { body: '<style>body{background:url("javascript:alert(1)")}</style>\n\nText' },
    })
    expect(wrapper.html()).not.toMatch(/<style/i)
    expect(wrapper.html()).toContain('Text')
  })

  it('renders ordinary markdown untouched — table, fenced code, link, image, bold, italic', () => {
    const body = [
      '# Heading',
      '',
      'A **bold** and *italic* sentence with a [link](https://example.com/docs) and an image:',
      '',
      '![alt text](https://example.com/pic.png)',
      '',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```js',
      'const x = 1',
      '```',
    ].join('\n')
    const wrapper = mount(KbDocRenderer, { props: { body } })
    const html = wrapper.html()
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

  it('still splits a fenced mermaid block out for the mermaid renderer', () => {
    const wrapper = mount(KbDocRenderer, {
      props: { body: '# Doc\n\n```mermaid\nflowchart TD\n  a --> b\n```\n' },
    })
    expect(wrapper.find('.kb-markdown').html()).toContain('<h1>Doc</h1>')
    expect(wrapper.find('.kb-mermaid').exists()).toBe(true)
  })

  it('parses each markdown block once per body, not on every render', async () => {
    const spy = vi.spyOn(marked, 'parse')
    const wrapper = mount(KbDocRenderer, { props: { body: '# One\n\ntext' } })
    const calls = spy.mock.calls.length
    expect(calls).toBe(1)
    await wrapper.vm.$forceUpdate()
    await wrapper.vm.$nextTick()
    expect(spy.mock.calls).toHaveLength(calls)
    spy.mockRestore()
  })
})
