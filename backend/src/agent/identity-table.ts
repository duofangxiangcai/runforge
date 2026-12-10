import type { IdentityAlias } from './identity'

// The roster below IS the recognition boundary, by policy: these four tracked people are who the
// approval path can name, and a spelling that is not in it is not treated as one of them — not an
// omission to close, but the rule doing its job. Downstream, a spelling outside this table resolves
// as `unknown`, and the executors read then refuses; that refusal is the intended outcome for anyone
// not on the roster, not a shortfall in this file. This is a disambiguation table, not an
// authorization list: being named here lets a spelling be recognised as a particular person,
// it does not grant that person anything, and adding someone to satisfy some other requirement would
// be exactly the mistake this comment exists to head off.
//
// Interim mechanism: identities are expected to come from the corporate SSO going forward, so this
// table and the spelling-matching around it are a bridge, not a system to keep growing — effort
// belongs in that migration, not in migrating more spellings into this file.
//
// The spellings below are fictional example values standing in for the original roster. What the
// table encodes is the SHAPE: several spellings per person, and no spelling resolving to two people.
//
// `ops/rollout/packages.json`'s `people` block is the closest existing, hand-maintained alias list
// and is the source for which spellings belong to which person. It is not imported at runtime, so a
// rollout-tracking edit never becomes a security change; `identity-table.spec.ts` instead fails when
// a rostered person's alias in that block is missing here, so the two lists cannot drift silently.
//
// `alice@example.com` deliberately does NOT appear under Bob: in the original evidence that email
// carried commits under a different author name, and listing it under two people here would
// reproduce that ambiguity inside this table and fail the "no spelling resolves to two people"
// test in `identity-table.spec.ts`.
//
// Other real authors are outside the roster and therefore not recognised — not a gap to fill by
// inventing a person id and an alias set for them. A readonly array of entries whose fields are all
// readonly (`IdentityAlias`): the one-spelling-one-person invariant is checked on the literal as
// written, so nothing may rewrite an entry at runtime.
export const IDENTITY_TABLE: readonly IdentityAlias[] = [
  {
    person: 'malte',
    // The account name is how the GitLab reports this person as an approver.
    usernames: ['mmg', 'dave.example'],
    emails: ['dave@example.com', 'dave.moog@example.com'],
    displayNames: ['Dave Example', 'Dave'],
  },
  {
    person: 'leon',
    usernames: ['bob.example'],
    emails: ['bob@example.com', 'bob.li@example.com', 'bob.li.extern@example.com'],
    displayNames: ['Bob Example'],
  },
  {
    person: 'lorin',
    usernames: ['alice.example', 'alice'],
    emails: ['alice@example.com', 'alice.luo.extern@example.com'],
    displayNames: ['Alice Example', 'Alice'],
  },
  {
    person: 'jack',
    usernames: ['carol.example', 'carol.wang.extern'],
    emails: ['carol.wang.extern@example.com', 'carol@example.com'],
    displayNames: ['Carol Example', 'Carol'],
  },
]
