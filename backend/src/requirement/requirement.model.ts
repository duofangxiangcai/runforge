// Requirement Interrogation data model (DESIGN 2026-07-23). Sessions are private to their owner;
// rounds/coverage/result are embedded as jsonb, read in one shot. Deliverable fields map to the
// team's templates/requirements.md (User Story + INVEST + EARS + Gherkin). draft is the upfront
// state added by context ingestion on 2026-08-03: the session is created but the first question
// hasn't been asked yet, and this is the stage where the author attaches repos and attachments.
// Without it, round 0's questions would have to be asked without visibility into the code —
// which is exactly the most valuable round.
export type Phase = 'draft' | 'goal_gate' | 'clarifying' | 'decomposed'
export type CoverageStatus = 'clear' | 'partial' | 'missing'
// keys are the ten category numbers '1'..'10' from §3.1
export type Coverage = Record<string, CoverageStatus>

export interface QuestionOption {
  key: string // 'A' | 'B' | ...
  description: string
}
export interface Question {
  category: number // 1..10
  text: string
  options: QuestionOption[] // empty array = short-answer question (≤5 words)
  recommended: string // option key, or short-answer suggestion
  rationale: string
}
export interface Answer {
  questionIndex: number // index into that same round's questions
  answer: string
}
export interface Round {
  index: number
  questions: Question[]
  answers: Answer[]
  askedAt: string // ISO
  answeredAt: string | null
}

export interface EarsRequirement {
  id: string // 'FR-001'
  pattern: string // 'ubiquitous'|'state-driven'|'event-driven'|'optional'|'unwanted'|'complex'
  text: string
}
export interface AcceptanceScenario {
  scenario: string
  given: string
  when: string
  then: string
}
export interface Invest {
  independent: boolean
  testable: boolean
  small: boolean
  notes: string
}
export interface Story {
  priority: 'P1' | 'P2' | 'P3'
  title: string
  asA: string
  iWant: string
  soThat: string
  whyPriority: string
  invest: Invest
  ears: EarsRequirement[]
  acceptance: AcceptanceScenario[]
}
export interface DecomposeResult {
  refinedRequirement: string
  stories: Story[]
  keyEntities: { name: string; note: string }[]
  successCriteria: { id: string; text: string }[]
  assumptions: string[]
  edgeCases: string[]
  needsClarification: string[]
}

export interface RequirementSession {
  id: number
  owner: string
  title: string
  originalText: string
  phase: Phase
  coverage: Coverage
  rounds: Round[]
  result: DecomposeResult | null
  repos: RepoRef[]
  attachments: AttachmentRef[]
  workspaceState: WorkspaceState | null
  // Bumped by every write; the model-call paths update compare-and-set against the value they read.
  version: number
  createdAt: string
  updatedAt: string
}
export interface SessionSummary {
  id: number
  title: string
  phase: Phase
  updatedAt: string
}

export interface CreateSession {
  owner: string
  title: string
  originalText: string
  phase: Phase
  coverage: Coverage
  rounds: Round[]
}
export interface SessionPatch {
  phase?: Phase
  coverage?: Coverage
  rounds?: Round[]
  result?: DecomposeResult | null
  repos?: RepoRef[]
  attachments?: AttachmentRef[]
  workspaceState?: WorkspaceState | null
}

// A repo attached to a session. **No token lives here**: the token is burned after use and never
// persisted to the database. `expired` means the record is still there but the workspace has
// been reclaimed by TTL — the frontend uses this to prompt "re-enter token to re-fetch" instead
// of showing a blank.
export interface RepoRef {
  id: string
  url: string
  branch: string
  slug: string
  status: 'ready' | 'failed' | 'expired'
  error: string | null
  clonedAt: string
}

export interface AttachmentRef {
  id: string
  filename: string
  size: number
  mime: string
  uploadedAt: string
  // The record is still there, but the bytes have already been reclaimed by TTL — this is the
  // attachment-side counterpart to RepoRef's `expired`. Omitted (default) means "still here".
  // With this field, recovery after reclamation can proceed one file at a time: when the author
  // re-uploads this one file, the others stay marked "gone" instead of being silently deleted,
  // so their names aren't lost either.
  expired?: boolean
}

export interface WorkspaceState {
  seededAt: string
  expiresAt: string
}
