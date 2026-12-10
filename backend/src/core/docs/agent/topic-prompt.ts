import { systemKeyOf } from './ambiguity'
import type { SystemCandidate } from './ambiguity'
import { parseFencedJson } from '../../util/fenced-json'

// What the model is told and what it is shown when a topic name could mean more than one system.
// The prompt sits beside the two functions that build and read its answer, the way
// `review-prompt.ts` keeps `REVIEW_SYSTEM` beside `renderRequest`: a prompt that lives away from
// its caller drifts from what the caller actually sends.
//
// This step LISTS and never decides. `ambiguityOf` is the only place a candidate list becomes a
// next step, so a model that also picked would make "the agent cannot determine which system the
// user means" a judgement no test can see.

export interface SystemsRequest {
  // The request, verbatim. The topic is inside it, and cutting the topic out first would be a
  // reading this step has not done yet.
  prompt: string
  // The systems this deployment knows. Handed in rather than held here: the names come from the
  // knowledge base's own front matter and the configured repositories, so a list in this file
  // would be a second copy that goes stale the day a repository is added.
  known: readonly string[]
}

export function renderSystems(request: SystemsRequest): string {
  return [
    'THE REQUEST, VERBATIM:',
    request.prompt,
    '',
    'THE SYSTEMS THIS DEPLOYMENT KNOWS:',
    ...(request.known.length === 0 ? ['(none are known)'] : request.known.map((s) => `- ${s}`)),
  ].join('\n')
}

export const SYSTEMS_SYSTEM = [
  'You read one documentation request and list the systems it could be about. You return one JSON',
  'object and nothing else.',
  '',
  'Name only systems from the list you are shown. A system that is not on the list is not a',
  'candidate, because nothing here can document it.',
  '',
  'Do not pick. Two systems is the right answer when the request fits two, and a person decides',
  'between them afterwards.',
  '',
  'List one system when the request names it or when only one fits. List none when the request',
  'fits no system on the list.',
  '',
  'Answer with exactly this shape:',
  '{"candidates": [{"system": "a name from the list", "why": "one sentence"}]}',
].join('\n')

interface ListedCandidate {
  system: string
  why: string
}

function listedIn(parsed: unknown): ListedCandidate[] {
  if (!parsed || typeof parsed !== 'object') return []
  const listed = (parsed as { candidates?: unknown }).candidates
  if (!Array.isArray(listed)) return []
  return listed
    .filter(
      (entry): entry is { system: string; why?: unknown } =>
        !!entry &&
        typeof entry === 'object' &&
        typeof (entry as { system?: unknown }).system === 'string',
    )
    .map((entry) => ({
      system: entry.system,
      why: typeof entry.why === 'string' ? entry.why.trim() : '',
    }))
}

/**
 * The model's answer into candidates, checked against what the deployment knows.
 *
 * Two rules, and both point the same way. A name that is on no known list is dropped, because a
 * candidate nothing can document is not a candidate, and a model that invents one would send the
 * whole request at a system that does not exist here. A name listed twice is folded, because one
 * system listed twice would read to `ambiguityOf` as an ambiguity between a thing and itself, and
 * the user would get a question with one answer.
 *
 * An answer this cannot read yields an empty list, which is the same result as "no system fits".
 * The two are deliberately not told apart: the only decision downstream is ask or continue, so
 * there is no third behaviour for them to select between, and NEITHER of them ever picks a system.
 * That is the direction this file must fail in.
 */
export function readSystems(raw: string, known: readonly string[]): SystemCandidate[] {
  const canonical = new Map(known.map((system) => [systemKeyOf(system), system]))
  const out = new Map<string, SystemCandidate>()

  for (const entry of listedIn(parseFencedJson(raw))) {
    const system = canonical.get(systemKeyOf(entry.system))
    if (system === undefined || out.has(system)) continue
    out.set(system, { system, why: entry.why })
  }

  return [...out.values()]
}
