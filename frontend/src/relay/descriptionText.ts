// A ticket description as readable text. ERPNext stores it as rich-text HTML, which is never rendered
// as markup here: block ends become line breaks, every other tag goes, and the few entities a rich-text
// editor writes are decoded, `&amp;` last so an escaped entity (`&amp;lt;`) stays the text it shows.
export function descriptionText(html: string | undefined): string {
  if (!html) return ''
  return stripTags(html.replace(/<(br|\/p|\/div|\/li)[^>]*>/gi, '\n'))
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Same result as `.replace(/<[^>]+>/g, '')` in one linear pass: the regex rescans to the end of the
// text from every `<` that has no closing `>`, which is quadratic on untrusted ticket text.
function stripTags(text: string): string {
  let out = ''
  let from = 0
  let open = text.indexOf('<')
  while (open !== -1) {
    const close = text.indexOf('>', open + 1)
    if (close === -1) break
    if (close === open + 1) {
      // `<>` is no tag: keep both characters and look for the next `<`.
      open = text.indexOf('<', open + 1)
      continue
    }
    out += text.slice(from, open)
    from = close + 1
    open = text.indexOf('<', from)
  }
  return out + text.slice(from)
}
