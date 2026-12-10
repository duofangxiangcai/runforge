// Lazy-loaded mermaid render shared by KbDocRenderer and DiagramPreview. The dependency is heavy,
// so it stays off the critical path and out of the unit tests.

// Mermaid uses the id for a temporary element in document.body and inside the SVG it returns. A
// per-component counter repeats across instances mounted at once, so the id gets a module-wide suffix.
let next = 0

export async function renderMermaid(id: string, code: string): Promise<{ svg: string }> {
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
  const unique = `${id}-${next++}`
  try {
    return await mermaid.render(unique, code)
  } catch (error) {
    // On a parse or draw error mermaid throws before removing its temporary nodes (the svg, its
    // `d`-prefixed wrapper and, sandboxed, the `i`-prefixed iframe), so each failure leaves them in
    // the body.
    for (const leftover of [unique, `d${unique}`, `i${unique}`]) {
      document.getElementById(leftover)?.remove()
    }
    throw error
  }
}
