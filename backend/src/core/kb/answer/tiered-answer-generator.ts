import type { ModelGateway } from '../../ai-provider'
import type { AgenticAnswerGenerator } from './agentic-answer-generator'
import type { AnswerEvent, KbAnswerGenerator, KbAskOptions } from './answer.types'
import type { SearchHit } from '../kb-shape'
import { RRF_K } from '../hybrid-search'
import { degradedEvents, type RetrieveThenGenerate } from './retrieve-then-generate'

// The top-level KbAnswerGenerator (design §2.2): always retrieves first via the fast path, then either
// finishes with the fast path's own single-shot generation or escalates to the agentic multi-round loop.
// Whether the agentic channels are served is decided at the call, not at assembly (design P§3.11):
// before escalating, `gate.check()` asks the gateway about the purpose the escalation would use, and
// only the two refusals that mean "not served by configuration" skip it: `purpose-unassigned`, and
// `wire-mismatch` of the tool purpose on a tool-less provider. Every other refusal (a disabled
// provider or model, a missing credential, any budget) is not a fallback: the generator escalates as
// configured and the call is refused, booked and surfaced like any other refusal (F7/F8).
//
// FOUR gates escalate, and they are deliberately of different kinds, because the single one this class
// started with could not fire at all on half the deployments this repo ships (see `ScoreScale` below):
//   1. `deepSearch`: the caller asked for it.
//   2. the SCORE of the strongest hit, against `confidenceThreshold`. Meaningful only on a scale where
//      that number means something, which is what the scale seam below is about.
//   3. `thinCoverage`: the whole retrieved pool lies in one document. Counts what came back instead of
//      measuring it, so it means the same thing on every score scale.
//   4. `multiClauseQuestion`: the QUESTION has several parts. Nothing about retrieval says a pool is
//      thin when it answers one part of four well, so no gate reading the retrieval can see this case.
//
// REMOVED 2026-09-18: THE SECOND LOOK, a fifth gate that re-read the cheap answer's opening and
// escalated when the prose said the sources did not cover the question. Holding that opening back
// cost about 2.6 s on EVERY question, and the three gap-answers measured against it were caught
// by neither the old detector nor the new one. So it was paid for on every question and was never
// shown to catch one. It is recorded here so the next reader does not rebuild it: a gate reading
// the ANSWER has to be shown catching a measured gap before it is worth the latency on the rest.
//
// `confidenceThreshold` (design 2026-07-14 §2.4, revisited 2026-07-16, corrected 2026-09-16/17): the
// threshold below which the fast path's strongest hit is treated as "not confident enough". The
// confidence signal is the STRONGEST hit's score, not the first hit's, so ranking (which may not be
// score-ordered for pgvector) is decoupled from that signal. What the number has to be depends entirely
// on the score SCALE of the active retrieval path, and this repo runs several at once: the developer's
// own deployment is a container stack on pgvector plus a local backend on the in-memory store. The
// scales are described on the constants below; `kb.module.ts` asks the store it just built which one it
// is, gives it its own default, and refuses a configured value that cannot work on it.
export class TieredAnswerGenerator implements KbAnswerGenerator {
  constructor(
    private readonly fast: RetrieveThenGenerate,
    private readonly agentic: AgenticAnswerGenerator | null,
    // The one carrying the code-search tools. null = CODE_SEARCH_ROOTS is not configured, or this
    // deployment does not go through the cli provider.
    // **Two generators rather than one configurable generator** (spec §3.1): ANSWER_GENERATOR is a
    // singleton constructed at startup, whereas code search has to be switched per request. Once two
    // of them are constructed, "the behavior for non-admins does not change by a single byte" is
    // guaranteed by the way they are constructed — the object on that path is the same one as today.
    private readonly agenticWithCode: AgenticAnswerGenerator | null,
    // The default is RRF_SCALE's, i.e. the value this class shipped with, so a caller that constructs
    // it by hand (every test does) behaves as it always did. Production never relies on it:
    // kb.module.ts always passes the scale-aware number.
    private readonly confidenceThreshold = RRF_SCALE.defaultThreshold,
    // Absent (a hand-built generator in a test) means every configured channel is served.
    private readonly gate?: Pick<ModelGateway, 'check'>,
  ) {}

  // A dry run, no row booked: the fallback cases are visible as the purpose's state on the Routes tab.
  private async notServed(purpose: 'kb-agentic' | 'kb-code-search'): Promise<boolean> {
    const refusal = await this.gate?.check({ purpose })
    return refusal?.code === 'purpose-unassigned' || refusal?.code === 'wire-mismatch'
  }

  async *generate(
    question: string,
    username: string,
    opts?: KbAskOptions,
  ): AsyncIterable<AnswerEvent> {
    const retrieved = await this.fast.retrieve(question, username, opts?.limit)
    const hits = retrieved.hits
    // Emitted here, before EITHER branch, because this generator consumes `fast.retrieve` directly
    // (never `fast.generate`) — so this is the only place the fast path's own degradation can be
    // seen — and because escalation is the branch that needs it most: a dead embedder produces zero
    // hits, zero hits is what triggers escalation, and the agentic loop then searches through the
    // same dead embedder and concludes the KB has nothing to say (design 2026-08-04 §6.1).
    yield* degradedEvents(retrieved)
    const topScore =
      hits.length === 0 ? Number.NEGATIVE_INFINITY : Math.max(...hits.map((h) => h.score))
    const lowConfidence =
      hits.length === 0 || topScore < this.confidenceThreshold || thinCoverage(hits)
    // When the code channel is not configured, fall back to the plain agentic generator — this is
    // **not** a refusal to escalate: whether to escalate is decided by the confidence, the code tools
    // only decide whether the toolbox holds three more things after the escalation. Getting this the
    // wrong way round would leave an admin who has the switch turned on without even the deep search
    // they were entitled to all along, whenever the code channel is not properly configured.
    const wantsEscalation = opts?.deepSearch || lowConfidence || multiClauseQuestion(question)
    let useCode = Boolean(opts?.codeSearch && this.agenticWithCode)
    if (wantsEscalation && useCode && (await this.notServed('kb-code-search'))) {
      useCode = false
    }
    let escalateTo = useCode ? this.agenticWithCode : this.agentic
    if (wantsEscalation && escalateTo && !useCode && (await this.notServed('kb-agentic'))) {
      escalateTo = null
    }
    if (escalateTo && wantsEscalation) {
      // Emitted before the escalation, and therefore necessarily ahead of any token the inner
      // layer produces, for the same ordering reason as `degraded`: the caller renders as events
      // arrive and stops as soon as it reads `done`, so a status arriving after the tokens is a
      // status nobody sees.
      if (useCode) {
        yield { type: 'code_search_started' }
      }
      // `history`, unlike `deepSearch`, has to be passed through: the inner multi-round loop has
      // no other source of context. The conditional spread instead of simply writing
      // `history: opts?.history` keeps calls "without a history" byte-identical to today.
      yield* escalateTo.generate(question, username, {
        limit: opts?.limit,
        ...(opts?.history ? { history: opts.history } : {}),
      })
      return
    }
    // `retrieved`, not just its hits: the single-shot prose has to be able to qualify itself, and this
    // is the branch a template/CLI-only deployment (agentic === null) always lands on. Through the fast
    // path's own rehydration, so that an answer written here stands on the same heading sections one
    // written by `fast.generate` would have had.
    yield* this.fast.generateFrom(question, await this.fast.rehydrate(retrieved, username))
  }
}

// ── the score scale ──────────────────────────────────────────────────────────────────────────────
//
// What a `SearchHit.score` means is a property of the retrieval path that produced it, and this repo
// ships three of them. A threshold is a number on ONE of those scales, and on the others it is either
// dead or always true; both failures are invisible from here, which is how 0.015 survived for months
// as a gate that had never once fired on anything but zero hits.
//
// `min`/`max` is the BAND the strongest hit of a non-empty retrieval lands in, because that is the hit
// the gate reads. A threshold at or below `min` has next to nothing left to fire on and one above `max`
// fires on every question, and those two are exactly what kb.module.ts refuses at startup.
//
// Band, not bound, and the difference matters when a refusal has to be read: on the RRF scale the floor
// is arithmetic and nothing can fall below it, while on the cosine scale it is where the embedder was
// MEASURED. A retrieval that reached its hit lexically only can score under that, so a refused cosine
// 0.5 is refused for being below everything measured, not for being impossible.
export interface ScoreScale {
  // Named in the startup line and in the refusal, so an operator can tell which scale they configured
  // a number for.
  name: string
  min: number
  max: number
  defaultThreshold: number
  // One sentence about what a number means here, appended to whatever this scale makes kb.module.ts
  // say out loud.
  meaning: string
}

// What a KbStore should answer when it is asked which scale its scores are on. Declared here rather
// than on the store port because the store does not otherwise care: the scale exists for this gate.
//
// NOT YET IMPLEMENTED BY EITHER STORE: `kb-store.ts`, `in-memory-kb-store.ts` and `pgvector-kb-store.ts`
// are outside this change's scope. Until they carry it, `kbScoreScale` (kb.module.ts) asks for the
// method and falls back to the concrete class it just constructed. The moment a store implements this,
// the fallback stops being consulted for it.
export interface KbScoreScaled {
  scoreScale(): ScoreScale
}

// The in-memory store's hybrid-search.ts fuses its two legs with RRF (one 1/(RRF_K + rank + 1) term per
// leg). The top hit of a single non-empty leg therefore already scores 1/61, and a hit ranked first on
// both legs scores 2/61: every non-empty retrieval's strongest hit lands inside that one 2x band.
const RRF_FLOOR = 1 / (RRF_K + 1)

export const RRF_SCALE: ScoreScale = {
  name: 'RRF fusion (in-memory store)',
  min: RRF_FLOOR,
  max: 2 * RRF_FLOOR,
  // Below the floor on purpose, which is to say the score gate is OFF on this scale. Inside the band a
  // number says only whether the lexical and the vector leg happened to agree on the same chunk, which
  // is a statement about RANK; it says nothing about how much of the question the retrieved set covers.
  // So there is no number here worth having, and `thinCoverage` plus `multiClauseQuestion` are what
  // escalate. The historical 0.015 is kept rather than -Infinity so that the startup line prints the
  // same value `.env.example` documents, and says of it that it cannot fire.
  defaultThreshold: 0.015,
  meaning:
    'an RRF score says which RANK a chunk reached in each leg, not how well it answers the question',
}

// The pgvector store reports each hit's own raw cosine similarity (pgvector-kb-store.ts: "rank by RRF,
// confidence by cosine"). Live e5 measurements: ~0.84-0.91 for good matches, ~0.72 for off-topic hits.
// The theoretical range is (0, 1], and 0.6..1 is the MEASURED band rather than a bound: e5 embeds
// unrelated text at ~0.7, so a threshold under 0.6 is as dead in practice here as 0.015 is on the RRF
// scale while looking perfectly sane. What can still land below the band is a hit the vector leg never
// reached (a purely lexical match carries no cosine of its own), so a refusal down there says "below
// everything this embedder was measured at", not "arithmetically impossible".
export const COSINE_SCALE: ScoreScale = {
  name: 'raw cosine similarity (pgvector + e5)',
  min: 0.6,
  max: 1,
  // Between the two measured bands and nearer the off-topic one, because escalation costs 20-50x: this
  // fires when everything retrieved looks like an off-topic hit, not when the best one is merely middling.
  defaultThreshold: 0.78,
  meaning:
    'a cosine score says how close the question and the chunk are, which is what this gate wants',
}

// A store this build does not know. Unbounded rather than guessed: an unknown range means the guard
// cannot judge a configured value, and it must not invent a range to judge it against.
export const UNKNOWN_SCALE: ScoreScale = {
  name: 'unknown (a KbStore this build cannot ask)',
  min: Number.NEGATIVE_INFINITY,
  max: Number.POSITIVE_INFINITY,
  defaultThreshold: RRF_SCALE.defaultThreshold,
  meaning: 'the range of scores from this store is not known here, so it is taken as configured',
}

// A reranker REWRITES every hit's score with its own cross-encoder output (reranker.ts, `applyRerank`),
// so on a reranked deployment the scores the gate reads never came from the store at all. The range of a
// cross-encoder output is a property of the rerank model, which nothing here can ask, so the pair is
// honest about knowing nothing rather than judging the operator's number against the store's range.
export function rerankedScale(base: ScoreScale): ScoreScale {
  return {
    name: `${base.name}, rewritten by the cross-encoder reranker`,
    min: Number.NEGATIVE_INFINITY,
    max: Number.POSITIVE_INFINITY,
    defaultThreshold: base.defaultThreshold,
    meaning:
      'rerank replaces every score with its own model output, so this threshold is compared against ' +
      'the reranker, not against ' +
      base.name,
  }
}

export interface ThresholdDecision {
  threshold: number
  source: 'config' | 'default'
  // Whether the resulting gate can fire at all, and whether it fires on every question. Both are
  // reported rather than only the bad one, so the startup line states the outcome either way.
  canFire: boolean
  alwaysFires: boolean
  // A configured value was outside the scale and was NOT used. This is what kb.module.ts warns on.
  rejected: boolean
  message: string
}

// The guard itself, pure so it can be tested without a module. A configured value that cannot work on
// the active scale is rejected rather than honored: honoring it is what produced a gate that was
// silently dead for the life of the deployment, and the opposite mistake (a value above `max`) escalates
// every single question at 20-50x the cost.
export function resolveConfidenceThreshold(
  scale: ScoreScale,
  raw: string | undefined,
): ThresholdDecision {
  const configured = Number(raw)
  // `Number(undefined)` is NaN and `Number('')` is 0: an unset variable falls back, a variable that is
  // present but empty (the shape a half-filled .env has) is a configured 0, and 0 is below every scale
  // this repo has, so it is rejected below instead of silently pinning the gate shut.
  const hasConfigured = Number.isFinite(configured)
  const usable = configured > scale.min && configured <= scale.max
  if (hasConfigured && usable) {
    return decision(configured, 'config', scale, false)
  }
  if (hasConfigured) {
    return decision(scale.defaultThreshold, 'default', scale, true, configured)
  }
  return decision(scale.defaultThreshold, 'default', scale, false)
}

function decision(
  threshold: number,
  source: 'config' | 'default',
  scale: ScoreScale,
  rejected: boolean,
  offending?: number,
): ThresholdDecision {
  const canFire = threshold > scale.min
  const alwaysFires = threshold > scale.max
  let effect = 'it can never fire, so coverage and question shape are the only gates left'
  if (alwaysFires) {
    effect = 'it would escalate EVERY question, at 20-50x the cost of a single-shot answer'
  } else if (canFire) {
    effect = 'it fires when the strongest hit is weaker than that'
  }
  // The fallback is named only when it IS one. `.env.example` used to ship the RRF default itself, so
  // the rejection read "0.015 cannot work here, falling back to 0.015" on every single boot, which
  // says of itself that it changed nothing and reads as a bug in the guard rather than as a report
  // about the configuration.
  const fallback =
    offending === threshold
      ? `The default for this scale is that same number, so nothing changes: the gate stays where the ` +
        `configuration already had it`
      : `Falling back to ${threshold}`
  const sourceName = source === 'config' ? 'KB_CONFIDENCE_THRESHOLD' : 'the default for this scale'
  const head = rejected
    ? `KB_CONFIDENCE_THRESHOLD=${offending} cannot work on this deployment: scores here are ` +
      `${scale.name} and the strongest hit lands in ${range(scale)}, so ` +
      `${outside(offending as number, scale)}. ${fallback}`
    : `KB confidence gate: scores are ${scale.name}, the strongest hit lands in ${range(scale)}, ` +
      `threshold ${threshold} (${sourceName})`
  return {
    threshold,
    source,
    canFire,
    alwaysFires,
    rejected,
    message: `${head}; ${effect}. Note: ${scale.meaning}.`,
  }
}

function outside(value: number, scale: ScoreScale): string {
  return value > scale.max
    ? 'it is above that range and would escalate every question'
    : // Not "could never fire": on the cosine scale the floor is where the embedder was measured, and
      // a hit that reached the pool lexically can sit under it. What is true on both scales is that
      // there is next to nothing left down there for the gate to catch.
      'it is at or below the bottom of that range, where next to nothing is left for it to fire on'
}

function range(scale: ScoreScale): string {
  return Number.isFinite(scale.min) && Number.isFinite(scale.max)
    ? `${round(scale.min)}..${round(scale.max)}`
    : 'a range this build does not know'
}

function round(value: number): number {
  return Number(value.toFixed(6))
}

// ── the coverage gate ────────────────────────────────────────────────────────────────────────────
//
// The gate that can actually fire on the RRF scale, and the only one that says something about COVERAGE
// rather than about rank: it counts what came back instead of measuring it, so it means the same thing
// on every score scale. A pool that lies entirely inside ONE document is a pool the multi-query merge
// could not spread: it searches several phrasings of the question, caps each document at two chunks
// and backfills from the rest of the corpus (multi-query.ts), so a single document surviving all of
// that means no phrasing reached anything else. That is exactly the retrieval the agentic loop's own
// re-searching can still rescue.
//
// Deliberately narrow, because escalation costs 20-50x and a gate that fires on a healthy eight-chunk
// pool across four documents would be worse than the dead one it replaces. It is not a cure for thin
// answers in general: on the three questions measured 2026-09-16 it does NOT fire, their pools spanned
// several documents each, and what those answers were missing was the section rehydration in
// retrieve-then-generate.ts rather than another retrieval.
export const MIN_COVERED_DOCUMENTS = 2

function thinCoverage(hits: SearchHit[]): boolean {
  return new Set(hits.map((h) => h.via.documentId)).size < MIN_COVERED_DOCUMENTS
}

// ── the multi-part question ──────────────────────────────────────────────────────────────────────
//
// A question with several parts is answered in one part by the single-shot tier, and no gate that looks
// at the retrieval can see it: measured 2026-09-16, "how does a released service version end up in the
// Rancher catalogue" (four named parts) retrieved a healthy two-document pool at a perfectly ordinary
// score and got one part answered, with the other three sitting in the corpus.
//
// Pure, cheap and syntactic on purpose: no model call, no corpus lookup, nothing to keep in sync. And
// CONSERVATIVE, because escalation costs 20-50x: every rule below needs a shape an ordinary one-part
// question does not have, and where a rule cannot be made tight in all three languages it is left to
// under-fire. Missing an escalation costs one thin answer; firing on ordinary questions costs the
// deployment.
export function multiClauseQuestion(question: string): boolean {
  return (
    closedQuestionClauses(question) >= 2 ||
    enumerationItems(question) >= 2 ||
    joinsTwoInterrogatives(question) ||
    distinctInterrogatives(question).size >= MIN_INTERROGATIVES ||
    listsNamedSystems(question)
  )
}

// Three DIFFERENT question words is a question with three questions in it. Two is not enough: "what is
// X and how is it used" is one topic asked twice, and the conjunction rule below already covers the
// genuinely two-part shape of it.
export const MIN_INTERROGATIVES = 3

// Three names of systems, and LISTED rather than merely mentioned. Two is the ordinary shape of a
// perfectly focused question ("does the CI pipeline push to the GitLab registry"), three is where a
// question starts spanning a landscape, but only when the three are named side by side. Counting
// them alone reads "Wie kommt die CSV per SFTP in die PCA?" as three systems, when a format, a
// protocol and a target on ONE path is the most ordinary question shape there is in this domain and
// has exactly one part. So an enumeration is required on top: a comma or a conjunction between the
// first name and the last, which is what a list looks like in all three languages.
export const MIN_NAMED_SYSTEMS = 3

// Enough text before a question mark to count as a question of its own, so "X? Y?" counts and a stray
// "?" or an "(?)" does not.
const MIN_CLAUSE_CHARS = 8

const INTERROGATIVES = new Set([
  // en
  'how',
  'what',
  'which',
  'where',
  'when',
  'why',
  'who',
  'whom',
  'whose',
  // de
  'wie',
  'was',
  'welche',
  'welcher',
  'welches',
  'welchen',
  'welchem',
  'wo',
  'wohin',
  'woher',
  'wann',
  'warum',
  'wieso',
  'weshalb',
  'wer',
  'wen',
  'wem',
  'wessen',
])

// zh has no spaces, so these are matched as substrings rather than as tokens.
const ZH_INTERROGATIVES = [
  '怎么',
  '怎样',
  '如何',
  // No separate entry for the longer form of "why": it ends in this one, so listing both would count a
  // single occurrence as two different question words.
  '什么',
  '哪些',
  '哪个',
  '哪里',
  '何时',
  '多少',
  '谁',
]

const COORDINATORS = new Set(['and', 'or', 'und', 'oder', 'sowie', 'bzw'])

const ZH_COORDINATORS = ['以及', '并且', '还有', '和', '与']

interface Mark {
  at: number
  kind: 'interrogative' | 'coordinator'
  word: string
}

// Every interrogative and every coordinator with the character position it sits at, in one list over
// all three languages, so the ordering rule below is written once.
function marks(question: string): Mark[] {
  const found: Mark[] = []
  for (const m of question.matchAll(/[A-Za-zÀ-ÖØ-öø-ÿ]+/g)) {
    const word = m[0].toLowerCase()
    const at = m.index ?? 0
    if (INTERROGATIVES.has(word)) {
      found.push({ at, kind: 'interrogative', word })
    } else if (COORDINATORS.has(word)) {
      found.push({ at, kind: 'coordinator', word })
    }
  }
  for (const [phrases, kind] of [
    [ZH_INTERROGATIVES, 'interrogative'],
    [ZH_COORDINATORS, 'coordinator'],
  ] as const) {
    for (const phrase of phrases) {
      for (let at = question.indexOf(phrase); at >= 0; at = question.indexOf(phrase, at + 1)) {
        found.push({ at, kind, word: phrase })
      }
    }
  }
  return found.sort((a, b) => a.at - b.at)
}

function distinctInterrogatives(question: string): Set<string> {
  return new Set(
    marks(question)
      .filter((m) => m.kind === 'interrogative')
      .map((m) => m.word),
  )
}

// "where the images are built AND how the sprint folder comes out of it": an interrogative, a
// coordinating conjunction, and then another interrogative is two questions in one sentence. The order
// is what makes this tight: "how do A and B relate" has the conjunction joining two NOUNS, and there
// is no second interrogative after it, so it does not fire.
function joinsTwoInterrogatives(question: string): boolean {
  const list = marks(question)
  const firstQuestion = list.findIndex((m) => m.kind === 'interrogative')
  if (firstQuestion < 0) {
    return false
  }
  const coordinator = list.findIndex((m, i) => i > firstQuestion && m.kind === 'coordinator')
  if (coordinator < 0) {
    return false
  }
  return list.some((m, i) => i > coordinator && m.kind === 'interrogative')
}

// How many question marks close a clause that actually holds a question.
function closedQuestionClauses(question: string): number {
  const parts = question.split(/[?？]/)
  let closed = 0
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i].trim().length >= MIN_CLAUSE_CHARS) {
      closed++
    }
  }
  return closed
}

// A typed-out list: "1. ... 2. ...", "- ... - ...", "a) ... b) ...". Anchored to a line start or to a
// separator so that a version number ("7.10") or a decimal cannot look like an item: the marker has to
// be followed by a space.
const ENUMERATION_ITEM = /(^|[\n;:,])[^\S\n]*(?:[-*•]|\(?\d{1,2}[.)]|\(?[a-h][.)])\s+/g

function enumerationItems(question: string): number {
  return [...question.matchAll(ENUMERATION_ITEM)].length
}

// Names of systems, by SHAPE rather than by a list of products, which would rot. Three shapes only:
//   - an acronym in capitals (PSA, PCA, PPA, HELM, CI),
//   - a name with a capital inside it (GitLab, ERPNext, PostgreSQL),
//   - a lower-case dotted identifier (values.yaml, container.de.example.com).
// Under-fires in German by construction: every German noun is capitalised, so plain capitalised words
// cannot be counted without counting the whole sentence, and "Rancher" therefore does not register. That
// is the safe direction, and the other rules catch the German cases measured so far.
const ACRONYM = /^[A-Z][A-Z0-9]{1,7}$/
const WORD = /^[A-Za-z][A-Za-z0-9]*$/
const DOTTED_IDENTIFIER = /^[a-z0-9]+(?:\.[a-z0-9]+)+$/

function looksLikeSystemName(word: string, shouting: boolean): boolean {
  if (DOTTED_IDENTIFIER.test(word)) {
    return true
  }
  if (shouting) {
    return false
  }
  if (ACRONYM.test(word)) {
    return true
  }
  // A capital INSIDE the word next to a lower-case one: GitLab, ERPNext, PostgreSQL. The FIRST letter
  // is deliberately not evidence of anything, because German capitalises every noun.
  return WORD.test(word) && /[A-Z]/.test(word.slice(1)) && /[a-z]/.test(word)
}

interface NameMark {
  name: string
  at: number
  end: number
}

// Every name of a system with the character positions it occupies, so the enumeration rule below can
// ask what stands BETWEEN two of them.
function namedSystemMarks(question: string): NameMark[] {
  // A question typed entirely in capitals would make every word an acronym.
  const shouting = question === question.toUpperCase()
  const found: NameMark[] = []
  for (const raw of question.matchAll(/[^\s,;:()"'„“”?!、，。]+/g)) {
    const start = raw.index ?? 0
    let offset = 0
    // Hyphens are split on so that a German compound cannot hide a name ("HELM-Repo"), and so that the
    // compound's own halves ("Sprint", "Ordner") fall out as ordinary capitalised words that no shape
    // matches.
    for (const token of raw[0].split('-')) {
      let word = token
      while (word.endsWith('.')) {
        word = word.slice(0, -1)
      }
      if (word.length >= 2 && looksLikeSystemName(word, shouting)) {
        found.push({
          name: word.toLowerCase(),
          at: start + offset,
          end: start + offset + word.length,
        })
      }
      offset += token.length + 1
    }
  }
  return found
}

// Three distinct names, listed as three rather than strung along one path: between the first of them
// and the last there is a comma or a coordinating conjunction. `marks` supplies the conjunctions, so
// the three languages are read from the same table the other rules use.
function listsNamedSystems(question: string): boolean {
  const names = namedSystemMarks(question)
  if (new Set(names.map((m) => m.name)).size < MIN_NAMED_SYSTEMS) {
    return false
  }
  const inBetween = question.slice(names[0].end, names.at(-1)!.at)
  return /[,;、，]/.test(inBetween) || marks(inBetween).some((m) => m.kind === 'coordinator')
}
