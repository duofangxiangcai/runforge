// The governance verb per operation, in one place, because two places would let a transport audit
// under a name nobody registered, and such a call is refused by the envelope forever
// (`kb-write.controller.ts`'s `KB_WRITE_ACTIONS` states the same rule for its own six routes).
//
// **One mechanism owns the registration: `DocAgentApiModule` (Task 25) registers `request`, `answer`,
// `feedback`, `authorize`, `cancel` and `sweep` in its `onApplicationBootstrap`.** The MCP lane
// registers nothing of its own: the gateway does call `registerWrite(tool.action)` for every
// `write` tool it assembles
// (`gateway/tool-gateway.service.ts:45`), and because the allow-list is a `Set` that second
// registration of `docs.agent.request` adds nothing. So the MCP side ASSERTS that `kb.document`'s
// action is `DOC_AGENT_ACTIONS.request` rather than naming a verb of its own, and the two names
// cannot drift apart into a route that audits under a name the allow-list never received.
//
// It lives under `core/` and not next to the controller, which is where the neighbour keeps its
// copy, for one reason: the MCP front end is a toolset under `core/docs/agent/` and nothing under
// `core/` may import an app module. Two transports reaching one service have to audit under one
// verb, so the constant has to sit where both can read it.
export const DOC_AGENT_ACTIONS = {
  request: 'docs.agent.request',
  // The answer to the agent's own question. A separate verb rather than a second request, because
  // `UC-DOCAG-3` resumes the SAME run: a request would open a second one and leave the first to the
  // sweep, under a user who had answered.
  answer: 'docs.agent.answer',
  feedback: 'docs.agent.feedback',
  // The SECOND call of `UC-KNOW-10`: the first returned a draft, this one authorizes the write.
  // The person travels as the actor and the confirmer, and the chain was opened under the service
  // actor precisely so the gate accepts them (`chainOpenerFor`).
  authorize: 'docs.agent.authorize',
  // Ending a run the person no longer wants, before the sweep would end it for them. A write
  // because it disposes a chain and a fetch-only clone with it.
  cancel: 'docs.agent.cancel',
  // THE SWEEP ITSELF, as an operator triggers it. The same write for the same reason as `cancel`
  // and over more runs: it disposes the chain and the clone of every run that has gone quiet, and
  // it reports each end into an inbox. It is a verb of its own rather than `cancel` over many runs,
  // because `cancel` is the party ending their own work and this is somebody ending everyone's, and
  // an audit log that spelled the two the same could not tell them apart afterwards.
  //
  // `WP-40.7` owns the schedule. Until it exists this verb is the only caller that
  // `DocAgentService.sweep` has, which is what makes `DOC_AGENT_RUN_TTL_MS` take effect at all.
  sweep: 'docs.agent.sweep',
  // A READ, and deliberately not on the bounded-write allow-list: it returns what the sweep already
  // recorded and changes nothing. `registerWrite` would also be wrong in the other direction, since
  // the list is what the envelope consults for `write: true` calls only.
  notices: 'docs.agent.notices',
} as const
