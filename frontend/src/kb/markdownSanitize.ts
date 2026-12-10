import DOMPurify from 'dompurify'

// The sanitiser for KB doc Markdown (Task 1.6, security · critical). `KbDocRenderer.vue` renders a KB
// doc body through `marked`, and `KnowledgeView.vue` also feeds it a doc's AI translation
// (`kb.translations[lang]?.body`), which is model output and therefore prompt-influenceable. `marked`
// passes raw inline HTML through unchanged, so its output must be sanitised before it reaches
// `v-html`. Pulled into its own module (rather than living inline in the component) so the
// `DOMPurify.addHook` call below runs exactly once — a module's top-level code executes once per
// module instantiation no matter how many times an importing component mounts, whereas the same call
// inside `<script setup>` would re-run, and re-register a new hook closure on DOMPurify's shared
// module-global hook array, on every `KbDocRenderer` mount (unbounded growth across KB navigation).

// The allow-list is the Markdown element set `marked` actually emits for a KB doc (headings, lists,
// tables, code, links, images, basic inline formatting) — nothing that carries a script context.
// `on*` handlers, `<script>` and `<style>` are dropped simply by never being in ALLOWED_TAGS/
// ALLOWED_ATTR (DOMPurify strips anything not allow-listed); `ALLOWED_URI_REGEXP` additionally
// narrows every URL attribute (`href`, `src`) to http(s)/mailto/same-document, so a `javascript:`
// or `data:` URL never survives.
const KB_MARKDOWN_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'a',
    'p',
    'br',
    'hr',
    'strong',
    'em',
    'del',
    's',
    'u',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'ul',
    'ol',
    'li',
    'blockquote',
    'pre',
    'code',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'img',
    'span',
  ],
  ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'colspan', 'rowspan', 'align'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#|\/(?!\/)|\.\.?\/)/i,
}

// DOMPurify's own default config keeps `data:` alive for `<img src>`/`<xlink:href>` regardless of
// `ALLOWED_URI_REGEXP` (its "keep image data URIs alive" carve-out for `DATA_URI_TAGS`), and that
// carve-out cannot be switched off through config alone (`ADD_DATA_URI_TAGS` only ever merges with
// the built-in set, never replaces it). The brief explicitly requires every `data:` URL dropped, so
// this hook overrides that carve-out unconditionally.
//
// Trade-off, not an oversight: this also drops a KB doc's legitimate inline base64 images
// (`data:image/...`), since it strips every `data:` value, not just non-image ones. That is what the
// brief asked for, so it stands.
DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
  if (/^\s*data:/i.test(data.attrValue)) {
    data.keepAttr = false
  }
})

export function sanitizeMarkdownHtml(html: string): string {
  return DOMPurify.sanitize(html, KB_MARKDOWN_PURIFY_CONFIG)
}
