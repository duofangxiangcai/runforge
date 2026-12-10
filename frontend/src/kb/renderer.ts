// The **renderer registry** (DESIGN-0003 §Generality — content-type axis). The reader never branches
// on content type; it picks a renderer by data. v1 has two entries — markdown + mermaid (REQ-0010) —
// and a new type is a new registration, not a consumer change. The pure part (how a body splits
// into blocks) lives here so they are unit-testable without a DOM; the actual marked /
// mermaid calls happen in the component.

export type RendererId = 'markdown' | 'mermaid'

export interface RenderBlock {
  type: RendererId
  content: string
}

// A fenced mermaid block, CommonMark-style: the opening fence starts a line (up to three spaces in),
// is three or more backticks or tildes, and names `mermaid` as the first word of its info string (any
// case, attributes allowed). The closing fence is a line of its own of the same character, at least
// as long as the opening one, so a shorter inner fence does not end the block. Group 1 is the opening
// run, group 2 the diagram source.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*mermaid(?![\w-])[^\n]*\n/
const FENCE_BODY = /([\s\S]*?)/
// A string, not a regex literal: on its own `\1` names a group that only exists once joined.
const FENCE_CLOSE = '^ {0,3}\\1(?:(?<=`)`*|(?<=~)~*)[ \\t]*\\r?$'
const MERMAID_FENCE = new RegExp(FENCE_OPEN.source + FENCE_BODY.source + FENCE_CLOSE, 'gim')

// Drop the blank lines around a markdown span, but nothing inside its first or last line: leading
// indentation there can be an indented code block.
function trimSpan(span: string): string {
  return span.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()
}

// Split a markdown body into ordered blocks, isolating fenced mermaid blocks (rendered by the mermaid
// renderer) from the surrounding markdown (rendered by marked). Pure + deterministic so the reader's
// render plan is testable; empty markdown spans are dropped.
//
// The blocks are the author's raw content, NOT escaped or sanitised: this only splits. Whoever puts a
// block into the DOM owns that (`KbDocRenderer.vue` runs marked's output through
// `sanitizeMarkdownHtml` before `v-html`).
export function splitBlocks(body: string): RenderBlock[] {
  const blocks: RenderBlock[] = []
  let lastIndex = 0

  for (const match of body.matchAll(MERMAID_FENCE)) {
    const before = trimSpan(body.slice(lastIndex, match.index))
    if (before.trim()) {
      blocks.push({ type: 'markdown', content: before })
    }
    blocks.push({ type: 'mermaid', content: match[2].trim() })
    lastIndex = match.index + match[0].length
  }

  const tail = trimSpan(body.slice(lastIndex))
  if (tail.trim()) {
    blocks.push({ type: 'markdown', content: tail })
  }
  // A body with no content at all still yields nothing to render (the reader shows an empty state).
  return blocks
}
