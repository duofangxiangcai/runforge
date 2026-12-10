import type { Coverage, DecomposeResult, Phase, Question, Round } from './requirement.model'

// §3.1 ten-category ambiguity scan taxonomy (borrowed from Spec-Kit clarify.md). id is stable, goal_gate uses only 1 and 9.
export const CATEGORIES: { id: number; name: string; hint: string }[] = [
  {
    id: 1,
    name: 'Functional Scope & Behavior',
    hint: 'core goals, success criteria, out-of-scope, personas',
  },
  {
    id: 2,
    name: 'Domain & Data Model',
    hint: 'entities, attributes, relationships, lifecycle, volume',
  },
  {
    id: 3,
    name: 'Interaction & UX Flow',
    hint: 'journeys, error/empty/loading states, accessibility',
  },
  {
    id: 4,
    name: 'Non-Functional Quality',
    hint: 'performance, scalability, availability, security, compliance',
  },
  {
    id: 5,
    name: 'Integration & External Deps',
    hint: 'external services, failure modes, data formats',
  },
  {
    id: 6,
    name: 'Edge Cases & Failure Handling',
    hint: 'negative scenarios, rate limiting, conflict resolution',
  },
  {
    id: 7,
    name: 'Constraints & Tradeoffs',
    hint: 'technical constraints, rejected alternatives, tradeoffs',
  },
  { id: 8, name: 'Terminology & Consistency', hint: 'canonical glossary, avoided synonyms' },
  {
    id: 9,
    name: 'Completion Signals',
    hint: 'acceptance criteria testability, Definition of Done',
  },
  {
    id: 10,
    name: 'Misc / Placeholders',
    hint: 'TODOs, unresolved decisions, unquantified adjectives',
  },
]

// Injection safety: domain context is hardcoded, never taken from the request body (per handoff-clarify-context.ts).
export const REQUIREMENT_DOMAIN =
  'This is a raw, possibly half-formed product/feature idea from a cross-border (DE/CN) R&D team. ' +
  'The author often has not yet clarified what effect they actually want or what "done" looks like. ' +
  'Your job is to interrogate the idea until the real intent and success signals are unambiguous.'

const CATEGORY_LINES = CATEGORIES.map((c) => `${c.id}. ${c.name} — ${c.hint}`).join('\n')

export function interrogateSystemPrompt(goalGateOnly: boolean): string {
  const base = [
    'You interrogate a raw requirement to remove ambiguity. Domain: ' + REQUIREMENT_DOMAIN,
    'Scan the current idea + answer history against these 10 ambiguity categories:',
    CATEGORY_LINES,
    'For EACH category output a status: "clear", "partial", or "missing".',
    'Then select 3 to 5 highest-value questions by (Impact × Uncertainty): only ask what materially ' +
      'affects architecture, data, decomposition, testing, or acceptance. Exclude trivial preferences.',
    'Each question MUST be answerable via multiple choice or in <=5 words, and MUST carry a ' +
      'recommended option with a 1-2 sentence rationale (so a stuck author can just accept it).',
    'Respond with ONLY a JSON object, no prose, of shape:',
    '{"coverage":{"1":"clear|partial|missing",...,"10":"..."},' +
      '"questions":[{"category":<1-10>,"text":"...","options":[{"key":"A","description":"..."}],' +
      '"recommended":"A","rationale":"..."}]}. options may be [] for a short-answer question.',
  ]
  if (goalGateOnly) {
    base.splice(
      1,
      0,
      'GOAL GATE: ask ONLY questions in categories 1 and 9 (functional goal + completion signals). ' +
        'Do NOT ask anything from categories 2-8 or 10 yet, no matter how tempting.',
    )
  }
  return base.join('\n')
}

export const DECOMPOSE_SYSTEM = [
  'You decompose a now-clarified requirement into a structured deliverable that MUST follow this chain: ',
  'User Story (Connextra: "As a <role>, I want <goal>, so that <benefit>") -> INVEST self-check -> ',
  'EARS requirements (each uses exactly one pattern: ubiquitous "The <system> shall <response>"; ',
  'state-driven "While <precondition>, the <system> shall <response>"; event-driven "When <trigger>, ',
  'the <system> shall <response>"; optional "Where <feature>, the <system> shall <response>"; unwanted ',
  '"If <trigger>, then the <system> shall <response>"; complex "While <precondition>, When <trigger>, ',
  'the <system> shall <response>") -> Gherkin acceptance (Given/When/Then).',
  'Prioritize stories P1/P2/P3, each independently testable, with a "why this priority" rationale.',
  'Where anything is still undetermined, emit a "[NEEDS CLARIFICATION: ...]" string in needsClarification; ',
  'do not invent facts.',
  'Respond with ONLY a JSON object of shape: {"refinedRequirement":"...","stories":[{"priority":"P1",',
  '"title":"...","asA":"...","iWant":"...","soThat":"...","whyPriority":"...","invest":{"independent":true,',
  '"testable":true,"small":true,"notes":"..."},"ears":[{"id":"FR-001","pattern":"event-driven","text":"..."}],',
  '"acceptance":[{"scenario":"...","given":"...","when":"...","then":"..."}]}],"keyEntities":[{"name":"...",',
  '"note":"..."}],"successCriteria":[{"id":"SC-001","text":"..."}],"assumptions":["..."],"edgeCases":["..."],',
  '"needsClarification":["..."]}.',
].join('')

// transcript → single text block (TextGenerationService.generate is one-shot). Per ClarifyService.renderTranscript.
// UiRadio binds option.key; the picked answer persisted to the DB is a bare letter (e.g. 'A'). At render time it
// expands to "<key>. <description>" so the model sees what the option means; the persisted value itself is unchanged.
export function renderSessionForPrompt(originalText: string, rounds: Round[]): string {
  const lines: string[] = [`ORIGINAL IDEA:\n${originalText}`]
  for (const r of rounds) {
    lines.push('', `--- Round ${r.index + 1} ---`)
    for (const a of r.answers) {
      const q = r.questions[a.questionIndex]
      if (q) lines.push(`Q: ${q.text}`, `A: ${renderAnswer(q, a.answer)}`)
    }
  }
  return lines.join('\n')
}

function renderAnswer(q: Question, answer: string): string {
  const picked = q.options.find((o) => o.key === answer)
  return picked ? `${picked.key}. ${picked.description}` : answer
}

// Grabs the first brace-balanced JSON object out of model output that may carry surrounding prose. Fail-open:
// returns null if nothing can be found.
// Brace counting skips content inside string literals (including escapes); otherwise a bare { or } appearing
// in text like refinedRequirement/notes/edgeCases would throw off the depth count, causing truncation,
// a JSON.parse throw, and a silent fail-open into an empty result.
export function extractJsonBlock(raw: string): unknown {
  try {
    return JSON.parse(raw.trim())
  } catch {
    // fall through to brace-scanning below
  }
  const start = raw.indexOf('{')
  if (start < 0) return null
  const end = balancedObjectEnd(raw, start)
  if (end < 0) return null
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
}

// Index of the `}` that closes the object opened at `start`, or -1 if it never closes.
function balancedObjectEnd(raw: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

export function parseInterrogateOutput(raw: string): { coverage: Coverage; questions: Question[] } {
  const obj = extractJsonBlock(raw) as { coverage?: Coverage; questions?: Question[] } | null
  if (!obj) return { coverage: {}, questions: [] }
  return {
    coverage: obj.coverage && typeof obj.coverage === 'object' ? obj.coverage : {},
    questions: Array.isArray(obj.questions) ? obj.questions : [],
  }
}

export function parseDecomposeOutput(raw: string): DecomposeResult {
  const empty: DecomposeResult = {
    refinedRequirement: '',
    stories: [],
    keyEntities: [],
    successCriteria: [],
    assumptions: [],
    edgeCases: [],
    needsClarification: [],
  }
  const obj = extractJsonBlock(raw) as Partial<DecomposeResult> | null
  if (!obj) return empty
  return {
    refinedRequirement: typeof obj.refinedRequirement === 'string' ? obj.refinedRequirement : '',
    stories: Array.isArray(obj.stories) ? obj.stories : [],
    keyEntities: Array.isArray(obj.keyEntities) ? obj.keyEntities : [],
    successCriteria: Array.isArray(obj.successCriteria) ? obj.successCriteria : [],
    assumptions: Array.isArray(obj.assumptions) ? obj.assumptions : [],
    edgeCases: Array.isArray(obj.edgeCases) ? obj.edgeCases : [],
    needsClarification: Array.isArray(obj.needsClarification) ? obj.needsClarification : [],
  }
}

// Prepended to the system prompt when a workspace is attached. At this point the model has Read/Grep/Glob, and
// cwd is the workspace.
//
// The last sentence is the last line of defense against the docx/pptx gap: the CLI can't open those formats, and
// the frontend already blocks them on upload, but if a file somehow slips through, the model must say "I can't
// open this" rather than guess at the contents from the filename and state it as if it were fact.
export const WORKSPACE_PREAMBLE = [
  'Your working directory holds everything the author attached to this requirement.',
  'Read CONTEXT.md FIRST: it maps every repository under repos/ (with its url and branch) and every',
  'attachment under attachments/. Then use Read/Grep/Glob to inspect whatever is relevant before you',
  'answer, and ground what you say in what the code and documents actually contain — not in what the',
  'names suggest. Stay inside this directory. If a file is in a format you cannot open, say so plainly',
  'and move on; never guess at its contents.',
].join(' ')

export function withWorkspace(system: string, hasWorkspace: boolean): string {
  return hasWorkspace ? `${WORKSPACE_PREAMBLE}\n\n${system}` : system
}

// Goal gate: goal_gate only advances to clarifying once both ① and ⑨ are clear; already at clarifying/decomposed never regresses.
export function nextPhase(current: Phase, coverage: Coverage): Phase {
  if (current !== 'goal_gate') return current
  return coverage['1'] === 'clear' && coverage['9'] === 'clear' ? 'clarifying' : 'goal_gate'
}
