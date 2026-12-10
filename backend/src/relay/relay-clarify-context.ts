// Relay's own domain context for the shared ClarifyService — plain text, hardcoded here (never
// accepted from the frontend, to keep the domain context out of reach of prompt injection via
// request body). Mirrors handoff-clarify-context.ts's approach for the Handoff consumer.
export const RELAY_TICKET_CLARIFY_CONTEXT =
  'This is a short brief a person is typing to describe a new DE<->CN collaboration ticket, before an ' +
  'AI fills a form from it. Your purpose is to make a too-vague brief actionable: if you cannot tell ' +
  'what the ticket is about, OR the problem/request is stated so broadly that no one could start on ' +
  'it, ask a single short question to pin down what is actually broken or needed and which area it ' +
  'concerns. Stop as soon as a colleague could pick the ticket up and start. Do NOT gather ' +
  'investigation detail the assignee will find themselves — when it started, root cause, exact ' +
  'reproduction steps, environment, logs; that is their job, not part of the brief. Ask at most one ' +
  'short, single-part question at a time; when the work is clear enough to act on, output DONE.'
