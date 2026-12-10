// One identity shape for every comparison in the approval path. Before this existed, the bot list
// and the executors list were compared exactly and case-sensitively against free text lifted from a
// commit trailer — and this repository's own fixtures write `Reviewed-By: Alice Example` next to a bot
// username of `alice` (`harness/station4/approval/signer.ts:12-14`).
export type PersonId = string

export interface IdentityAlias {
  readonly person: PersonId
  usernames: readonly string[]
  emails: readonly string[]
  displayNames: readonly string[]
}

export type IdentityResolution =
  | { kind: 'resolved'; person: PersonId; via: 'username' | 'email' | 'display-name' }
  // Two spellings genuinely disagree. `ops/rollout/README.md` records that `alice@example.com`
  // carries 26 commits under the author name `bob`, and `scripts/rollout.js` refuses to answer in
  // that case rather than picking. Collapsing this into `unknown` would lose the reason, and
  // collapsing it into `resolved` would invent an answer.
  | { kind: 'ambiguous'; candidates: readonly PersonId[] }
  | { kind: 'unknown'; raw: string }

const norm = (s: string): string => s.trim().toLowerCase()

export function resolveIdentity(raw: string, table: readonly IdentityAlias[]): IdentityResolution {
  const needle = norm(raw)
  const hits: { person: PersonId; via: 'username' | 'email' | 'display-name' }[] = []

  for (const alias of table) {
    if (alias.usernames.some((u) => norm(u) === needle)) {
      hits.push({ person: alias.person, via: 'username' })
    } else if (alias.emails.some((e) => norm(e) === needle)) {
      hits.push({ person: alias.person, via: 'email' })
    } else if (alias.displayNames.some((d) => norm(d) === needle)) {
      hits.push({ person: alias.person, via: 'display-name' })
    }
  }

  // An array, not a Set: this crosses the HTTP boundary and a Set serialises to `{}`. The order is
  // the table's order (first match first). Callers only refuse on `ambiguous`, they never pick from
  // `candidates`, so the order carries no meaning beyond being stable for a given table.
  const people = [...new Set(hits.map((h) => h.person))]
  if (people.length === 0) return { kind: 'unknown', raw }
  if (people.length > 1) return { kind: 'ambiguous', candidates: people }
  // `via` is informational: within one alias the precedence is username, then email, then display
  // name (the `else if` chain above); across several aliases of the same person it is the first
  // alias in table order. Nothing branches on it.
  return { kind: 'resolved', person: hits[0].person, via: hits[0].via }
}
