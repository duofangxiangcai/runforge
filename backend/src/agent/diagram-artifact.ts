// The backend realisation of the AI Diagramming creative step (DESIGN-0007 §Generation). The `diagram`
// capability is a DRAFT-ONLY step: an idea + diagram type become editable diagram-as-code plus the
// structured annotation, and NOTHING is written back — the deterministic requirements transform, the
// human review and the human Attach are the gates. This builder is deterministic (no model, no clock,
// no random source): the same idea yields identical output, so the demo is repeatable. It mirrors the
// frontend `src/diagram/diagramGen.ts`; the two are intentionally kept in sync across the FE/BE seam.

export type DiagramType =
  | 'flowchart'
  | 'sequence'
  | 'state'
  | 'er'
  | 'class'
  | 'gantt'
  | 'mindmap'
  | 'journey'
  | 'wireframe'

const DIAGRAM_TYPES: DiagramType[] = [
  'flowchart',
  'sequence',
  'state',
  'er',
  'class',
  'gantt',
  'mindmap',
  'journey',
  'wireframe',
]

export type RenderKind = 'mermaid' | 'svg'

export interface Annotation {
  title: string
  description: string
  nodeNotes: string[]
  assumptions: string[]
}

export interface DiagramArtifact {
  diagramType: DiagramType
  renderKind: RenderKind
  diagramCode: string
  annotation: Annotation
}

// Split an idea into a handful of concise, ordered steps (sentence/clause punctuation + common DE/EN/ZH
// connectors), dropping empties and capping the count so a diagram stays legible. Deterministic.
export function extractSteps(idea: string, max = 6): string[] {
  const parts = idea
    .split(/[.;:!?\n,]|\b(?:then|and|after that|next|dann|danach|und)\b|然后|接着|并且|并/gi)
    .map((p) => (p ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  return parts.slice(0, max)
}

// Mermaid-safe label: collapse whitespace, strip the quotes/brackets that would break node syntax,
// cap. `;` and `#` go too: several builders insert the label unquoted, and Mermaid reads `;` as a
// statement separator (a sequence `Note`, a journey `title`) and `#` as an entity-code start (a
// journey task), so either one in an idea broke the whole diagram. `:` and `,` need no stripping
// here: `extractSteps` already splits on them, so no step carries one.
function sanitizeLabel(text: string, cap = 48): string {
  const t = text
    .replace(/["[\]{}|<>;#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const capped = t.length > cap ? `${t.slice(0, cap - 1).trimEnd()}…` : t
  return capped || 'step'
}

// A PascalCase-ish identifier for entity/state/class nodes (letters + digits only).
function ident(text: string, fallback: string): string {
  const id = text
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('')
    .slice(0, 24)
  return id || fallback
}

// One identifier per step, distinct even when two steps share their first 24 identifier characters
// (`ident` truncates): a repeat gets its step index appended, so an `er` diagram never relates an
// entity to itself and a class never lists the same member twice by accident.
function uniqueIdents(texts: string[], fallback: string): string[] {
  const seen = new Set<string>()
  return texts.map((text, i) => {
    let id = ident(text, `${fallback}${i}`)
    if (seen.has(id)) id = `${id}${i}`
    seen.add(id)
    return id
  })
}

// Structured annotation from the idea + its steps (the share-as-requirements payload; human-editable).
export function buildAnnotation(idea: string, steps: string[]): Annotation {
  const trimmed = idea.replace(/\s+/g, ' ').trim()
  const title = (trimmed.split(/[.\n!?]/)[0] ?? '').trim().slice(0, 80) || 'Untitled idea'
  return {
    title,
    description: trimmed,
    nodeNotes: steps,
    assumptions: steps.length ? [`The flow only proceeds when "${steps[0]}" succeeds`] : [],
  }
}

// ---- per-type Mermaid builders ------------------------------------------------------------------

function flowchart(title: string, steps: string[]): string {
  const lines = [`flowchart TD`, `    start(["${sanitizeLabel(title)}"])`]
  let prev = 'start'
  steps.forEach((s, i) => {
    const id = `n${i}`
    lines.push(`    ${id}["${sanitizeLabel(s)}"]`, `    ${prev} --> ${id}`)
    prev = id
  })
  lines.push(`    ${prev} --> done(["Done"])`)
  return lines.join('\n')
}

function sequence(title: string, steps: string[]): string {
  const lines = [
    `sequenceDiagram`,
    `    actor User`,
    `    participant System`,
    `    Note over User,System: ${sanitizeLabel(title)}`,
  ]
  steps.forEach((s, i) => {
    const arrow = i % 2 === 0 ? 'User->>System' : 'System-->>User'
    lines.push(`    ${arrow}: ${sanitizeLabel(s)}`)
  })
  return lines.join('\n')
}

function state(title: string, steps: string[]): string {
  const lines = [
    `stateDiagram-v2`,
    `    note "Idea: ${sanitizeLabel(title)}" as N1`,
    `    [*] --> S0`,
  ]
  steps.forEach((s, i) => {
    const next = i + 1 < steps.length ? `S${i + 1}` : '[*]'
    lines.push(`    S${i} --> ${next}: ${sanitizeLabel(s, 24)}`)
  })
  return lines.join('\n')
}

function er(title: string, steps: string[]): string {
  const lines = [`erDiagram`, `    %% ${sanitizeLabel(title)}`]
  const entities = uniqueIdents(steps, 'Entity')
  for (let i = 0; i + 1 < entities.length; i++) {
    lines.push(`    ${entities[i]} ||--o{ ${entities[i + 1]} : relates`)
  }
  if (entities.length === 1) {
    lines.push(`    ${entities[0]} {`, `        string id`, `    }`)
  }
  return lines.join('\n')
}

function classDiagram(title: string, steps: string[]): string {
  const cls = ident(title, 'Idea')
  const lines = [`classDiagram`, `    class ${cls} {`]
  uniqueIdents(steps, 'step').forEach((m) => lines.push(`        +${m}()`))
  lines.push(`    }`)
  return lines.join('\n')
}

// A fixed, arbitrary start date keeps the builder deterministic (no clock, see the header); every
// later task starts `after` the previous one, so no step count can produce an invalid date.
const GANTT_START = '2026-01-01'

function gantt(title: string, steps: string[]): string {
  const lines = [
    `gantt`,
    `    title ${sanitizeLabel(title)}`,
    `    dateFormat YYYY-MM-DD`,
    `    section Plan`,
  ]
  steps.forEach((s, i) => {
    const start = i === 0 ? GANTT_START : `after t${i - 1}`
    lines.push(`    ${sanitizeLabel(s, 30)} :t${i}, ${start}, 1d`)
  })
  return lines.join('\n')
}

function mindmap(title: string, steps: string[]): string {
  const lines = [`mindmap`, `  root(("${sanitizeLabel(title)}"))`]
  steps.forEach((s) => lines.push(`    ${sanitizeLabel(s)}`))
  return lines.join('\n')
}

function journey(title: string, steps: string[]): string {
  const lines = [`journey`, `    title ${sanitizeLabel(title)}`, `    section Flow`]
  steps.forEach((s, i) => lines.push(`      ${sanitizeLabel(s, 30)}: ${(i % 5) + 1}: User`))
  return lines.join('\n')
}

// Low-fi SVG wireframe placeholder (the image-model path is reserved — DESIGN-0007 §Non-goals).
// Exported (only) so `sanitizeDiagramSvg`'s allow-list can be tested against genuine generator
// output, not a hand-written guess at what it produces.
export function wireframe(title: string, steps: string[]): string {
  const rowH = 44
  const height = 70 + steps.length * rowH
  const rows = steps
    .map(
      (s, i) =>
        `  <rect x="20" y="${60 + i * rowH}" width="360" height="32" rx="4" fill="#f3f4f6" stroke="#9ca3af"/>\n` +
        `  <text x="32" y="${80 + i * rowH}" font-family="sans-serif" font-size="13" fill="#374151">${escapeXml(
          sanitizeLabel(s, 44),
        )}</text>`,
    )
    .join('\n')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="${height}" role="img">\n` +
    `  <rect x="1" y="1" width="398" height="${height - 2}" rx="6" fill="#ffffff" stroke="#d1d5db"/>\n` +
    `  <text x="20" y="34" font-family="sans-serif" font-size="15" font-weight="700" fill="#111827">${escapeXml(
      sanitizeLabel(title),
    )}</text>\n` +
    `${rows}\n</svg>`
  )
}

// Strip active content from an SVG before it is stored (Task 1.6, security · critical). The
// `wireframe` diagramType is the only `svg` render kind, and its diagram-as-code can come straight
// from the model (`diagramArtifactFromModelText`), so it is prompt-influenceable; the stored
// artifact is later injected as-is via `v-html` in `DiagramPreview.vue` — a live DOM insertion, so
// anything left in place (including SMIL animation elements that rewrite an attribute at render
// time, e.g. `<animate attributeName="href" .../>` inside an `<a>`) actually runs.
//
// A first version of this function was a BLOCK-list (name the bad tags/attributes). A reviewer broke
// it: `<animate>`/`<set>` rewrite `href`/`xlink:href` at render time, so a sanitiser that only looks
// at literal `href=`/`xlink:href=` attributes never sees the value that ends up live on the link, and
// a `<style>` element carrying `url(javascript:...)` was not on the block-list either. A block-list
// fixes the instance found, not the class of bug — the next unlisted element is the next bypass.
//
// This is an ALLOW-list instead: every element and attribute this function does not name is dropped,
// including `<animate>`/`<set>`/`<animateTransform>`/`<animateMotion>`/`<style>`/`<use>`/`<a>`/
// anything else, by construction rather than by enumeration.
//
// The allow-list is exactly what `wireframe()` above emits — read it, not guessed: `<svg>` with
// `xmlns`/`width`/`height`/`role`; `<rect>` with `x`/`y`/`width`/`height`/`rx`/`fill`/`stroke`;
// `<text>` with `x`/`y`/`font-family`/`font-size`/`font-weight`/`fill` and its text content. The
// deterministic `wireframe()` builder never needs a link, and the model prompt for the `diagram`
// capability (`seedPrompts()` in `core/prompts/prompt-repository.ts`) only ever asks for Mermaid — it
// does not instruct the model to produce SVG at all, so a `wireframe`-typed run reaching here with
// SVG only happens via `diagramArtifactFromModelText`'s fenced-block extraction plus `looksValid`'s
// root-tag check, i.e. exactly the prompt-influenceable path this function has to assume is hostile.
// So `<a>` (and anything else that can carry an `href`/`xlink:href`, such as `<use>`/`<image>`) is not
// on the allow-list at all — simpler and strictly safer than allow-listing `<a>` plus an `https:`-only
// URL check, and it matches what a wireframe placeholder actually needs: none of this.
//
// This is still a plain string/regex tokeniser, not a DOM/XML parser (none is a dependency of this
// package). It is materially harder to bypass than the block-list it replaces because an unknown
// element or attribute is rejected by default, but a regex tokeniser can still be confused by
// malformed markup a real parser would reject outright (e.g. an unescaped `>` inside an unquoted
// attribute value ending a tag match early). A DOM-based sanitiser (e.g. running this through
// `jsdom` + `dompurify`, the same library already added to the frontend for Task 1.6's Markdown half)
// would close that residual gap; not added in this round per the reviewer's instruction.
const WIREFRAME_ALLOWED_TAGS = new Set(['svg', 'rect', 'text'])
const WIREFRAME_ALLOWED_ATTRS = new Set([
  'xmlns',
  'width',
  'height',
  'role',
  'x',
  'y',
  'rx',
  'fill',
  'stroke',
  'font-family',
  'font-size',
  'font-weight',
])
// Elements whose content is dropped along with the tag — not just unwrapped — because leaving their
// text behind is still worth avoiding even though it is inert once the wrapping tag is gone (a
// `<style>` body full of CSS, or a `<script>` body full of JS, as plain text in an SVG nobody asked
// for).
const WIREFRAME_STRIP_CONTENT_TAGS = ['script', 'style', 'foreignObject']

export function sanitizeDiagramSvg(svg: string): string {
  let src = svg
    // Comments, CDATA, processing instructions and DOCTYPE/ENTITY declarations carry no legitimate
    // content for a wireframe SVG and are a classic parser-confusion vector (e.g. hiding a `>` inside
    // a comment to desynchronise a regex tokeniser) — dropped outright, before tokenising tags.
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')

  for (const tag of WIREFRAME_STRIP_CONTENT_TAGS) {
    src = src
      .replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '')
      .replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '')
  }

  // Every remaining `<...>` token is a tag (opening, closing, or self-closing). Anything whose name
  // is not on the allow-list is dropped outright — its own attributes/content disappear with it — and
  // everything on the allow-list is rebuilt keeping only allow-listed attributes, so an attacker gets
  // no attribute (and so no `href`/`xlink:href`/`on*`/anything else) that was not explicitly kept.
  // `[^<>]*` alone covers the name run too (`[\w:-]` is a subset of `[^<>]`), so there is no overlap
  // between two quantifiers to backtrack over.
  return src.replace(/<\/?[a-zA-Z][^<>]*>/g, (tag) => {
    const nameMatch = /^<\/?([a-zA-Z][\w:-]*)/.exec(tag)
    const name = (nameMatch ? nameMatch[1] : '').toLowerCase()
    if (!WIREFRAME_ALLOWED_TAGS.has(name)) {
      return ''
    }
    if (tag.startsWith('</')) {
      return `</${name}>`
    }
    const selfClose = /\/\s*>$/.test(tag)
    const attrsSrc = tag.replace(/^<[a-zA-Z][\w:-]*/, '').replace(/\/?>$/, '')
    const attrs: string[] = []
    // A name only starts at the beginning of a `[\w:.-]` run (lookbehind), skipping a leading
    // `[\d.-]` prefix, so a long run without `=` is scanned once instead of once per position. The
    // name captured is the same one as before: the run's suffix from its first `[a-zA-Z_:]` char.
    const ATTR_RE = /(?<![\w:.-])[\d.-]*([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let m: RegExpExecArray | null
    while ((m = ATTR_RE.exec(attrsSrc)) !== null) {
      const attrName = m[1].toLowerCase()
      if (!WIREFRAME_ALLOWED_ATTRS.has(attrName)) {
        continue
      }
      const value = (m[2] ?? m[3] ?? '').replaceAll('"', '&quot;')
      attrs.push(`${attrName}="${value}"`)
    }
    return `<${name}${attrs.length ? ` ${attrs.join(' ')}` : ''}${selfClose ? '/' : ''}>`
  })
}

function escapeXml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

const MERMAID_BUILDERS: Record<
  Exclude<DiagramType, 'wireframe'>,
  (title: string, steps: string[]) => string
> = {
  flowchart,
  sequence,
  state,
  er,
  class: classDiagram,
  gantt,
  mindmap,
  journey,
}

function renderKindFor(type: DiagramType): RenderKind {
  return type === 'wireframe' ? 'svg' : 'mermaid'
}

// Coerce an untyped run input into a known diagram type (default flowchart) so a bad/missing value
// still yields a valid diagram rather than a crash.
export function asDiagramType(value: unknown): DiagramType {
  return typeof value === 'string' && (DIAGRAM_TYPES as string[]).includes(value)
    ? (value as DiagramType)
    : 'flowchart'
}

// The deterministic generator entry point. Empty/blank ideas still produce a valid (placeholder)
// diagram + an annotation flagged for human input, so the tool never emits broken Mermaid.
export function buildDiagramArtifact(idea: string, diagramType: DiagramType): DiagramArtifact {
  const steps = extractSteps(idea)
  const padded = steps.length ? steps : ['describe the first step']
  const annotation = buildAnnotation(idea, steps)

  const diagramCode =
    diagramType === 'wireframe'
      ? wireframe(annotation.title, padded)
      : MERMAID_BUILDERS[diagramType](annotation.title, padded)
  const renderKind = renderKindFor(diagramType)

  return {
    diagramType,
    renderKind,
    diagramCode: renderKind === 'svg' ? sanitizeDiagramSvg(diagramCode) : diagramCode,
    annotation,
  }
}

// The diagram-as-code candidates in a model's answer. The `diagram` prompt instructs the model to
// emit "only a fenced ```mermaid block; no prose", but a model may put another block (JSON, prose)
// first, so every fenced block is a candidate, in order; with no fence the whole trimmed text is.
// Fences are found with an index scan (the model answer is unbounded, and a lazy regex body after
// an optional-whitespace header backtracks super-linearly when a fence is never closed). A block's
// content is everything up to the next fence, minus a leading language line such as `mermaid`.
const FENCE = '```'
const FENCE_LANG_LINE = /^[\w-]+[ \t]*\r?\n/

function modelCodeCandidates(text: string): string[] {
  const fences: string[] = []
  let open = text.indexOf(FENCE)
  while (open !== -1) {
    const close = text.indexOf(FENCE, open + FENCE.length)
    if (close === -1) {
      break
    }
    fences.push(
      text
        .slice(open + FENCE.length, close)
        .replace(FENCE_LANG_LINE, '')
        .trim(),
    )
    open = text.indexOf(FENCE, close + FENCE.length)
  }
  return fences.length ? fences : [text.trim()]
}

// The header each diagram type's code must start with. A model answer of another kind (a `gantt`
// block when `flowchart` was asked for) is not accepted: the artifact would claim one type and carry
// another.
const EXPECTED_HEADER: Record<DiagramType, RegExp> = {
  flowchart: /^(flowchart|graph)\b/i,
  sequence: /^sequenceDiagram\b/i,
  state: /^stateDiagram(-v2)?\b/i,
  er: /^erDiagram\b/i,
  class: /^classDiagram\b/i,
  gantt: /^gantt\b/i,
  mindmap: /^mindmap\b/i,
  journey: /^journey\b/i,
  wireframe: /^<svg[\s>]/i,
}

// A cheap sanity gate so we never hand prose/JSON to the renderer: the code must start with the
// header of the requested type. Anything else → the caller falls back to the deterministic builder.
function looksValid(diagramType: DiagramType, code: string): boolean {
  return EXPECTED_HEADER[diagramType].test(code.trimStart())
}

// Build the artifact from a MODEL answer (DESIGN-0007 §Generation — the creative step is AI): the model
// supplies the diagram-as-code; the annotation (the share-as-requirements payload) stays the
// deterministic, human-editable draft derived from the idea. Returns null when the model produced
// nothing usable, so the caller can fall back to the fully deterministic generator.
export function diagramArtifactFromModelText(
  idea: string,
  diagramType: DiagramType,
  text: string | undefined,
): DiagramArtifact | null {
  if (!text?.trim()) {
    return null
  }
  const diagramCode = modelCodeCandidates(text).find((code) => looksValid(diagramType, code))
  if (!diagramCode) {
    return null
  }
  const renderKind = renderKindFor(diagramType)
  return {
    diagramType,
    renderKind,
    diagramCode: renderKind === 'svg' ? sanitizeDiagramSvg(diagramCode) : diagramCode,
    annotation: buildAnnotation(idea, extractSteps(idea)),
  }
}
