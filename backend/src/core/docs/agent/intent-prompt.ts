// What the model is told before it reads one request, and how the request is shown to it. Beside
// the reader rather than away from it, the way `review-prompt.ts` sits beside `review-verdict.ts`:
// a prompt that lives away from its caller drifts from what the caller actually sends.
//
// It asks for ONE reading and nothing else. The model does not decide whether the topic is
// documented (`coverage.ts` and `relevance.ts` answer that between them, and the latter is a
// separate call with the pages in front of it), it does not decide what the next step is
// (`route.ts` does, from a table), and it never sees a page. Widening it would move a decision the
// corpus names out of a table and into a sentence nobody can test.
//
// WHAT KEEPS THIS FILE AND `intent.ts` FROM DRIFTING is the spec and nothing in the code here: the
// system text below names the verdicts in prose, and `intent-prompt.spec.ts` loops over
// `DOC_VERDICTS` asserting every published verdict is named, then reads `INTENT_EXAMPLE_ANSWER`
// back through `readIntent`. A renamed verdict therefore fails a test rather than passing quietly.

// The example the prompt shows, exported so the spec can read it back through `readIntent`. A
// prompt asking for a shape the reader refuses is the one drift a test can close here, and an
// example buried in a string literal is exactly where that would go unnoticed.
export const INTENT_EXAMPLE_ANSWER =
  '{"kind": "change", "adds": true, "removes": false, "verdict": "too-thin"}'

export const INTENT_SYSTEM = [
  'You read ONE request about documentation and answer with one JSON object and nothing else.',
  'You never answer the request itself, you never write documentation, and you never say whether',
  'the knowledge base documents the topic. Another step knows that.',
  '',
  'kind:',
  '- "question": the user asks something. The answer changes no documentation.',
  '- "change": the user asks for documentation to change.',
  '',
  'adds and removes: what the change would do to the knowledge base. A request can do both. A',
  'question sets both to false.',
  '',
  'verdict: what the user says about the documentation THAT ALREADY EXISTS.',
  '- "none": the user passes no judgement on it.',
  '- "too-thin": the user calls it not detailed enough, or asks for more on a topic it covers.',
  '- "too-long": the user calls it too detailed, or asks to drop part of what it says.',
  '',
  "The verdict records the user's words about existing text, never your own opinion of that text.",
  'When the user judges nothing, the verdict is "none".',
  '',
  'Answer with exactly this shape:',
  INTENT_EXAMPLE_ANSWER,
].join('\n')

// Labelled and fenced, because everything below the label is the user's own text and some of it
// will read as an instruction. The label is what lets the model tell the request it is classifying
// from the task it was given.
export function renderIntent(userPrompt: string): string {
  return ['THE REQUEST, VERBATIM:', '---', userPrompt, '---'].join('\n')
}
