import {
  buildDiagramArtifact,
  diagramArtifactFromModelText,
  sanitizeDiagramSvg,
  wireframe,
} from './diagram-artifact'

// Task 1.6 (security · critical): `diagramArtifactFromModelText` accepts model-supplied SVG for the
// `wireframe` diagram type after only a root-tag check (`looksValid`). The model answer is
// prompt-influenceable, and the artifact is later injected via `v-html` in `DiagramPreview.vue`, so a
// hostile answer becomes stored XSS unless the SVG is sanitised here, before the artifact is stored.
//
// `sanitizeDiagramSvg` is an ALLOW-list (element + attribute), not a block-list: a review round found
// that a block-list only closes the instance found, not the class of bug — `<animate>`/`<set>` rewrite
// `href`/`xlink:href` at render time, so a literal-attribute block-list never sees the value that ends
// up live on the link, and `<style>` carrying `url(javascript:...)` was not on the block-list either.
// The five payloads below are exactly what broke the earlier version (3 bypasses + 2 controls that
// already worked), reproduced here as the regression test for the allow-list rewrite.
describe('sanitizeDiagramSvg', () => {
  it.each([
    [
      'SMIL <animate> rewriting an <a> href at render time',
      '<svg><a id="x"><animate attributeName="href" values="javascript:alert(1)"/><text>Click</text></a></svg>',
    ],
    [
      'SMIL <set> rewriting an <a> xlink:href at render time',
      '<svg><a><set attributeName="xlink:href" to="javascript:alert(1)"/><text>Go</text></a></svg>',
    ],
    [
      '<style> carrying a javascript: url()',
      '<svg><style>rect{fill:url(javascript:alert(1))}</style><rect/></svg>',
    ],
    ['a bare <script> element (control)', '<svg><script>alert(1)</script></svg>'],
    ['an onload= handler (control)', '<svg onload="alert(1)"><rect/></svg>'],
  ])('strips %s', (_label, svg) => {
    const out = sanitizeDiagramSvg(svg)
    expect(out).not.toMatch(/javascript:|<script|onload=|<style|<animate|<set\b/i)
  })

  it('unwraps the disallowed <a>/<animate>/<set> elements but keeps the inert <text> content', () => {
    const out = sanitizeDiagramSvg(
      '<svg><a id="x"><animate attributeName="href" values="javascript:alert(1)"/><text>Click</text></a></svg>',
    )
    expect(out).toBe('<svg><text>Click</text></svg>')
  })

  it('drops every element not on the allow-list, not just the ones a block-list would have named', () => {
    // <foreignObject>, <use>, and an unknown/future element all fall out for free — none of them is
    // enumerated anywhere in the sanitiser, they are simply absent from the allow-list.
    const out = sanitizeDiagramSvg(
      '<svg><foreignObject><img src=x onerror=alert(1)></foreignObject>' +
        '<use href="#evil"/><totallyMadeUpElement onclick="alert(1)"/><rect/></svg>',
    )
    expect(out).toBe('<svg><rect/></svg>')
  })

  it('strips every on* event-handler attribute from an allowed element', () => {
    const out = sanitizeDiagramSvg('<svg onmouseover="alert(1)" onclick=\'alert(2)\'><rect/></svg>')
    expect(out).not.toMatch(/on\w+\s*=/i)
    expect(out).toBe('<svg><rect/></svg>')
  })

  it('drops <a> (and so any href/xlink:href) entirely — a wireframe never needs a link', () => {
    const out = sanitizeDiagramSvg(
      '<svg><a href="https://example.com"><text>Click</text></a></svg>',
    )
    expect(out).not.toContain('href')
    expect(out).not.toContain('<a')
    expect(out).toContain('<text>Click</text>')
  })

  it('leaves genuine wireframe() generator output byte-identical', () => {
    const svg = wireframe('Idea title', ['first step', 'second step', 'third step'])
    expect(sanitizeDiagramSvg(svg)).toBe(svg)
  })
})

describe('diagramArtifactFromModelText — wireframe SVG is sanitised before the artifact is returned', () => {
  it('strips a script smuggled through the model answer', () => {
    const artifact = diagramArtifactFromModelText(
      'idea',
      'wireframe',
      '```svg\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect/></svg>\n```',
    )
    expect(artifact).not.toBeNull()
    expect(artifact?.renderKind).toBe('svg')
    expect(artifact?.diagramCode).not.toMatch(/<script/i)
  })

  it('strips an onload handler smuggled through the model answer', () => {
    const artifact = diagramArtifactFromModelText(
      'idea',
      'wireframe',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect/></svg>',
    )
    expect(artifact?.diagramCode).not.toMatch(/onload=/i)
  })

  it('strips a SMIL-animated href smuggled through the model answer', () => {
    const artifact = diagramArtifactFromModelText(
      'idea',
      'wireframe',
      '<svg><a><animate attributeName="href" values="javascript:alert(1)"/><text>Click</text></a></svg>',
    )
    expect(artifact?.diagramCode).not.toMatch(/javascript:|<animate|<a[\s>]/i)
    expect(artifact?.diagramCode).toContain('Click')
  })

  it('does not touch mermaid diagram-as-code (not an svg render kind)', () => {
    const artifact = diagramArtifactFromModelText('idea', 'flowchart', 'flowchart TD\n  a --> b')
    expect(artifact?.renderKind).toBe('mermaid')
    expect(artifact?.diagramCode).toBe('flowchart TD\n  a --> b')
  })
})

describe('buildDiagramArtifact — labels and identifiers stay valid Mermaid', () => {
  it('strips the `;` and `#` that Mermaid reads as syntax in unquoted labels', () => {
    const idea = 'User logs in; checks # of orders. ship #1 then verify'
    const sequence = buildDiagramArtifact(idea, 'sequence').diagramCode
    const journey = buildDiagramArtifact(idea, 'journey').diagramCode
    expect(sequence).toContain('Note over User,System: User logs in checks of orders')
    expect(journey).not.toMatch(/[;#]/)
  })

  it('keeps entity and member identifiers distinct when two steps share a 24-character prefix', () => {
    const idea =
      'validate the incoming customer order request then validate the incoming customer order response'
    const er = buildDiagramArtifact(idea, 'er').diagramCode
    expect(er).toContain('ValidateTheIncomingCusto ||--o{ ValidateTheIncomingCusto1 : relates')
    const cls = buildDiagramArtifact(idea, 'class').diagramCode
    expect(cls).toContain('+ValidateTheIncomingCusto()')
    expect(cls).toContain('+ValidateTheIncomingCusto1()')
  })

  it('chains gantt tasks with `after`, so no step count yields an invalid date', () => {
    const code = buildDiagramArtifact('a then b then c', 'gantt').diagramCode
    expect(code).toContain('a :t0, 2026-01-01, 1d')
    expect(code).toContain('b :t1, after t0, 1d')
    expect(code).toContain('c :t2, after t1, 1d')
  })
})

describe('diagramArtifactFromModelText — picks the block that matches the requested type', () => {
  it('skips a leading non-diagram fenced block and takes the first valid one', () => {
    const text = '```json\n{"note": "x"}\n```\n\n```mermaid\nflowchart TD\n  a --> b\n```'
    expect(diagramArtifactFromModelText('idea', 'flowchart', text)?.diagramCode).toBe(
      'flowchart TD\n  a --> b',
    )
  })

  it('rejects a diagram of another kind than the one requested', () => {
    const text = '```mermaid\ngantt\n  title x\n```'
    expect(diagramArtifactFromModelText('idea', 'flowchart', text)).toBeNull()
    expect(diagramArtifactFromModelText('idea', 'gantt', text)?.diagramCode).toBe(
      'gantt\n  title x',
    )
  })

  it('still reads a fence that opens straight onto the diagram header', () => {
    const text = '```flowchart TD\n  a --> b```'
    expect(diagramArtifactFromModelText('idea', 'flowchart', text)?.diagramCode).toBe(
      'flowchart TD\n  a --> b',
    )
  })
})
