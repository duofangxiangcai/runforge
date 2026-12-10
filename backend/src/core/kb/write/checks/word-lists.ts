// The four closed lists the mechanical checks read. Closed is the point, not a limitation:
// `UC-DOCGL-5` says the harness "keeps no project dictionary and no alias registry", because an
// open-world check ("is every term the right one?") reports every unregistered term as a false
// positive. A fixed list is the part that earns its place without configuration.
//
// The writing standard these come from lives outside this repository. It is deliberately not
// vendored: a copy of an external style guide is a category the documentation guidelines exclude
// from the knowledge base, and only the data the checks need is committed here.

// The marketing adjectives. "No marketing adjectives" in the standard, enumerated.
export const BANNED_WORDS = [
  'seamless',
  'robust',
  'powerful',
  'cutting-edge',
  'effortless',
  'world-class',
  'next-generation',
  'revolutionary',
] as const satisfies readonly string[]

// Nominalizations as PHRASES rather than a suffix rule. A `-tion` suffix rule reports "the
// documentation", "one iteration" and every other legitimate noun in the corpus, which is the
// open-world failure above wearing a different hat. These are the constructions the standard's
// self-lint names, where a plain verb exists and is shorter.
export const NOMINALIZATIONS = [
  'perform an analysis',
  'perform a check',
  'perform a review',
  'carry out an analysis',
  'carry out a review',
  'make a decision',
  'make an assumption',
  'give consideration',
  'provide an explanation',
  'take into consideration',
] as const satisfies readonly string[]

// Phrasal verbs, from the self-lint's "phrasal verb ("spin up")? Replace with a plain verb." Closed
// for the same reason as the nominalizations: "any verb followed by a particle" would report "look
// at", "rely on" and every other ordinary verb-and-preposition pair in the corpus.
//
// Each entry lists the verb's forms EXPLICITLY rather than deriving them with a suffix rule, because
// the common phrasal verbs are the irregular ones ("spun up", "tore down", "left out"), and a suffix
// rule that missed those would miss the forms a page actually writes. `plain` is what the finding
// tells the author to write instead, which is why an entry is more than the phrase.
//
// Left out on purpose: "log in", "check out", "roll back", "roll out", "sign in" and "back up".
// They are terms of art of the tools this knowledge base describes, and the guidelines stop the
// short-word rule at a term of art. "carry out" is left out because two nominalizations above
// ("carry out an analysis", "carry out a review") start with it, and a sentence holding one of them
// would draw two findings for one rewrite. The price: "carry out" with any other object goes
// unflagged.
export interface PhrasalVerb {
  forms: readonly string[]
  particle: string
  plain: string
}

export const PHRASAL_VERBS: readonly PhrasalVerb[] = [
  { forms: ['spin', 'spins', 'spun', 'spinning'], particle: 'up', plain: 'start' },
  { forms: ['fire', 'fires', 'fired', 'firing'], particle: 'up', plain: 'start' },
  { forms: ['boot', 'boots', 'booted', 'booting'], particle: 'up', plain: 'start' },
  { forms: ['kick', 'kicks', 'kicked', 'kicking'], particle: 'off', plain: 'start' },
  { forms: ['shut', 'shuts', 'shutting'], particle: 'down', plain: 'stop' },
  { forms: ['tear', 'tears', 'tore', 'torn', 'tearing'], particle: 'down', plain: 'remove' },
  { forms: ['set', 'sets', 'setting'], particle: 'up', plain: 'configure' },
  { forms: ['figure', 'figures', 'figured', 'figuring'], particle: 'out', plain: 'find' },
  { forms: ['find', 'finds', 'found', 'finding'], particle: 'out', plain: 'learn' },
  { forms: ['point', 'points', 'pointed', 'pointing'], particle: 'out', plain: 'show' },
  { forms: ['look', 'looks', 'looked', 'looking'], particle: 'up', plain: 'find' },
  { forms: ['leave', 'leaves', 'left', 'leaving'], particle: 'out', plain: 'omit' },
  { forms: ['turn', 'turns', 'turned', 'turning'], particle: 'on', plain: 'enable' },
  { forms: ['turn', 'turns', 'turned', 'turning'], particle: 'off', plain: 'disable' },
  { forms: ['wrap', 'wraps', 'wrapped', 'wrapping'], particle: 'up', plain: 'finish' },
  { forms: ['get', 'gets', 'got', 'gotten', 'getting'], particle: 'rid of', plain: 'remove' },
]

// British spelling, from the standard's "American spelling" rule. Keyed on the British form
// because that is what a check searches for; the value is what the finding tells the author to
// write instead, which is the whole reason this is a map and not a list.
export const BRITISH_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ['colour', 'color'],
  ['behaviour', 'behavior'],
  ['favour', 'favor'],
  ['organise', 'organize'],
  ['organisation', 'organization'],
  ['optimise', 'optimize'],
  ['analyse', 'analyze'],
  ['recognise', 'recognize'],
  ['centre', 'center'],
  ['metre', 'meter'],
  ['defence', 'defense'],
  ['licence', 'license'],
  ['catalogue', 'catalog'],
  ['dialogue', 'dialog'],
  ['cancelled', 'canceled'],
  ['travelling', 'traveling'],
])
