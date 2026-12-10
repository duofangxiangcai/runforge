// The knowledge MCP endpoint, as the descriptor validator needs it. `HARNESS_MCP_URL` is a URL —
// it is what `ClaudeCodeAdapter` turns into `--mcp-config` — while `guardrail.egress` is a list of
// HOSTS, so one of the two has to be projected onto the other. Projecting the URL down to its host
// (rather than asking operators for a second, hand-kept key) means the endpoint the Pod dials and
// the endpoint its egress list must allow can never drift apart.
//
// It lives in `harness/declaration` rather than in `workflow/descriptor` because THREE of its four
// consumers are harness facts — the descriptor validator (via `HarnessValidationContext.mcpHost`),
// the dispatch path (via `LifecycleConfig.mcpHost`, which resolves `@knowledge-mcp` in a guardrail's
// egress list) and the CLI adapter (via `mcpEndpointFrom`, which builds `--mcp-config`).
//
// FIX ROUND 4 / MINOR. The paragraph above used to say "BOTH consumers", and round 3 falsified it:
// the fourth consumer is `gateway/mcp/mcp-access.ts`, which is NOT a harness fact — it derives the
// default `MCP_ALLOWED_HOSTS` for the unauthenticated `/api/mcp`. So `harness/declaration` now has
// dependants in three modules (`harness`, `workflow`, `gateway`) rather than two. That is still the
// right home, but for a narrower reason than the old sentence gave: the dependency edges all point
// the SAME WAY. Verified with ripgrep at the time of writing — `src/gateway` imports from
// `src/harness`, while neither `src/harness` nor `src/workflow` imports anything from `src/gateway`
// — so there is no cycle, and this file must not acquire one by reaching back into a consumer. It
// depends on nothing but `URL`, which is what lets all four ask it the one question.
//
// Returns `undefined`, never `''`. That distinction is the whole safety of this function: an empty
// host must never be treated as "matches" by the guardrail-egress check, nor as a resolvable address
// by `resolveEgress`. Both call sites guard on truthiness as well — belt and braces, because a
// vacuously-passing guardrail is the single failure mode this whole area keeps producing.
//
// FIX ROUND 1 / Minor 2. `''` was not the only unusable host `new URL()` will hand back. Measured:
// `new URL('http://*/api/mcp').hostname` is `'*'`, and `'http://*.internal/x'` gives `'*.internal'`.
// Both used to travel all the way through — `resolveEgress` would put `'*'` on the allow-list handed
// to the workspace port, and `validateStationHarness` would accept `egress: ['*']` as "the exact
// host this deployment dials". The commit that shipped this said the symbol resolves to "never a
// wildcard"; that was true of the UNRESOLVED path and false of a wildcard an operator put into
// HARNESS_MCP_URL. It is operator self-harm rather than attacker input, but the guarantee was
// stated as structural, so make it structural: a host is a name or an IP literal, and anything
// carrying a character outside that alphabet is a configuration error, not an address.
const HOST_ALPHABET = /^[A-Za-z0-9._:[\]-]+$/

// FIX ROUND 2 / F-3. The alphabet above was applied to the SYMBOL-RESOLUTION path only, so the
// "never a wildcard" guarantee held for a host this deployment resolved and not for one a manifest
// DECLARED. Measured before this: `resolveEgress(['', '*', 'ok.example'], {mcpHost:'h'})` returned
// `hosts: ['', '*', 'ok.example']`, and `validateStationHarness` accepted
// `egress: ['*.internal', 'mcp$.x', '0.0.0.0/0', '']` with zero errors — while REFUSING `@bogus`
// two lines above. Same question, two answers. Exported so the guardrail asks it in the same words,
// including the empty string: `egress.ts`'s own comment says an empty host "authorises nothing
// anybody can name", and that sentence was only ever enforced against `cfg.mcpHost`.

// FIX ROUND 5. The alphabet is necessary and NOT sufficient: every character of `.` is in it, and
// `new URL('http://./api/mcp').hostname` really is `'.'`. Measured before this, that single typed dot
// travelled exactly as far as the wildcard once did — onto the allow-list handed to the workspace
// port, and into the default `MCP_ALLOWED_HOSTS` that is the anti-rebinding control on the
// unauthenticated `/api/mcp`. Same for `..`, `-`, `_` and `:`. So ask the two questions a name has to
// answer as well:
//
//   1. it contains something that is not punctuation — a host made only of separators names nothing;
//   2. none of its dot-separated labels is empty — `.internal` and `a..b` are not names either.
//
// A single TRAILING dot is the root-anchored FQDN spelling (`backend.default.svc.`), which the
// positive twin in the spec already pins as accepted, so it is stripped before the labels are counted
// rather than refused.
//
// A bracketed IPv6 literal needs NO special case, and an early `startsWith('[')` exemption was
// written here and then deleted: mutation testing showed removing it changed no answer, because
// `[::1]` carries a digit for (1) and splits into one non-empty label for (2). Do not add it back as
// "defensive" — it would be a branch no input can reach, which this file has already paid for once.
const ALPHANUMERIC = /[A-Za-z0-9]/

function hasNamedLabels(value: string): boolean {
  const withoutRoot = value.endsWith('.') ? value.slice(0, -1) : value
  return withoutRoot.split('.').every((label) => label.length > 0)
}

export function isHostShaped(value: string): boolean {
  return HOST_ALPHABET.test(value) && ALPHANUMERIC.test(value) && hasNamedLabels(value)
}

// FIX ROUND 2 / F-1. `HARNESS_MCP_URL` has FOUR consumers and they must agree about one question:
// is there a usable endpoint? The registry (`workflow.module.ts`) and the dispatch path
// (`LifecycleConfig.mcpHost`) asked `mcpHostFrom`; `ClaudeCodeAdapter` asked
// `Boolean(process.env.HARNESS_MCP_URL)`. Measured on the shipped `planning` station with
// `HARNESS_MCP_URL=http://*/api/mcp`: the dispatch was ACCEPTED with `egress: []` and yet argv
// carried ten `mcp__workbench__*` grants plus `--mcp-config` pointed at `http://*/api/mcp`. Ten tools the
// model believes in, none of them reachable — and a refused tool call is read as "the knowledge
// base has nothing on this" (design §6.1), which is the one failure this whole chain exists to
// prevent. So the adapter now asks THIS, which is `mcpHostFrom` with the answer projected back onto
// the URL: the endpoint iff it has a host. One parse, one answer, everywhere.
//
// FIX ROUND 3 / F-2. "THREE" was wrong when it was written: the FOURTH consumer is
// `gateway/mcp/mcp-access.ts`, which derives the DEFAULT `MCP_ALLOWED_HOSTS` — the DNS-rebinding
// control on the unauthenticated `/api/mcp` — from this same key. It had its own `new URL().host`
// parse that never asked `isHostShaped`, so for `http://*/api/mcp` the harness said "no host, no
// endpoint" while the gateway put `{name:'*'}` on a security control's allow-list: same variable,
// two answers, one file away. It now calls `mcpHostFrom` first and only then splits the port it
// needs off `.host`, so "one parse, one answer, everywhere" is a property of the code rather than
// an aspiration. That change can only ever REMOVE entries from the default allow-list, which is the
// direction Task 12's "the middleware may be stricter than the SDK, never looser" permits.
export function mcpEndpointFrom(url: string | undefined): string | undefined {
  const raw = url?.trim()
  if (!raw || !mcpHostFrom(raw)) return undefined
  return raw
}

// FIX ROUND 3 / F-4. `HARNESS_MCP_URL` is dialled as HTTP and nothing else: `ClaudeCodeAdapter`
// hard-codes `"type":"http"` into `--mcp-config`, and the endpoint it points at is this backend's
// own `/api/mcp`. So a value carrying any other scheme is a configuration error there by exactly
// the argument the `catch` below already makes about a bare hostname — and letting it through was
// measurably the §6.1 shape: `mcp://backend.default.svc/api/mcp` produced ten `mcp__workbench__*` grants,
// a `--mcp-config {"type":"http","url":"mcp://…"}` the CLI cannot dial, and an egress entry for a
// host nothing will ever contact. Ten tools the model believes in and a refused call it reads as
// "the knowledge base has nothing on this".
const DIALLABLE_SCHEMES = new Set(['http:', 'https:'])

// FIX ROUND 4 / MODERATE 1. The refusal round 3 introduced made two operator-facing messages FALSE.
// Both said the value "is not a URL with a host", and for `mcp://backend.default.svc/api/mcp` that
// sentence is false on its face: `new URL(…).hostname` is `'backend.default.svc'`. The operator
// checks the host, finds it correct, and goes looking in the wrong file — while the actual remedy
// (change the scheme) is never named. The two refusals need two remedies, so they need two words.
//
// Same mechanism as `station-harness.schema.ts`'s `EGRESS_DIAGNOSIS_ROLE`/`EGRESS_DIAGNOSIS_SHAPE`
// and for the same measured reason: a twin test written `not.toContain('some literal')` has all of
// its discriminating power parasitic on the OTHER message still containing that literal, so a
// reword silently makes the guard vacuous. Anchor both the message and both twins on these two
// constants, and assert they are non-substrings of each other, and decoupling becomes impossible.
//
// The host phrase deliberately does NOT say "does not parse to a URL with a host", even though
// `.env.example` may be read that way: `new URL('http://*/api/mcp').hostname` is `'*'`, so for the
// wildcard — the value F-1 was measured with — that sentence would be false in exactly the way this
// fix exists to stop. What is true of every value in this bucket is that none of them yields one
// USABLE host name: no URL at all, an empty host, or a host outside `HOST_ALPHABET`.
export const MCP_URL_REFUSED_HOST =
  'a value with no usable host name (not a URL at all, or a host that is empty or carries a ' +
  'character an address cannot contain)'
export const MCP_URL_REFUSED_SCHEME = 'a URL whose scheme is not http:// or https://'

// Why the value `mcpHostFrom` refused was refused, or `undefined` when it was not refused at all
// (unset, empty, or usable). This is a CLASSIFIER, not a second parse: the decision is still
// `mcpHostFrom`'s and this function never contradicts it — it only re-reads the value to say which
// of the two remedies the operator needs. Scheme is reported first because it is the outer error:
// `mcp://*/x` is both, and fixing the scheme is what makes the host question meaningful.
export function mcpUrlRefusal(url: string | undefined): string | undefined {
  const raw = url?.trim()
  if (!raw || mcpHostFrom(raw)) return undefined
  try {
    if (!DIALLABLE_SCHEMES.has(new URL(raw).protocol)) return MCP_URL_REFUSED_SCHEME
  } catch {
    // Not a URL at all (a bare hostname lands here) — the no-host answer below is the true one.
  }
  return MCP_URL_REFUSED_HOST
}

export function mcpHostFrom(url: string | undefined): string | undefined {
  const raw = url?.trim()
  if (!raw) return undefined
  try {
    // `hostname`, not `host`: the port belongs to the dial, not to the egress identity, and an
    // egress entry is written as a host name.
    const parsed = new URL(raw)
    if (!DIALLABLE_SCHEMES.has(parsed.protocol)) return undefined
    const host = parsed.hostname
    // `[`/`]`/`:` are here for the IPv6 literal form `new URL` returns (`[::1]`); `_` because real
    // service names carry it. `*` and `?` are the ones this exists to refuse.
    if (!host || !isHostShaped(host)) return undefined
    return host
  } catch {
    // A bare host ("mcp.example.internal") lands here too. Deliberately not repaired by prefixing a
    // scheme: HARNESS_MCP_URL is consumed as a URL by the CLI adapter, so a value that is not one
    // is a configuration error there as well, and quietly making it work here would hide that.
    return undefined
  }
}
