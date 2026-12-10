// The model is asked to output exactly two lines:
//   QUESTION
//   <one clarifying question, plain text>
// or:
//   DONE
//   <the full clarified text, plain text, may itself be multi-line>
// The first line must be an exact marker (case-insensitive, trimmed). Payload is free text, not JSON —
// unlike cli-agentic-streamer.ts's TOOL_CALL, there is no brace-balanced scan; we split on the first
// newline instead, since a JSON envelope would force the model to escape long freeform prose.
export function parseClarifyProtocol(
  raw: string,
): { phase: 'question'; question: string } | { phase: 'done'; clarifiedText: string } | null {
  const trimmed = raw.trim()
  const newlineIdx = trimmed.indexOf('\n')
  if (newlineIdx < 0) return null
  const marker = trimmed.slice(0, newlineIdx).trim().toUpperCase()
  const payload = trimmed.slice(newlineIdx + 1).trim()
  if (!payload) return null
  if (marker === 'QUESTION') return { phase: 'question', question: payload }
  if (marker === 'DONE') return { phase: 'done', clarifiedText: payload }
  return null
}
