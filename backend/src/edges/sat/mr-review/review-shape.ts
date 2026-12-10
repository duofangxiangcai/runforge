// Shapes for the SAT MR review (copied from the old mr-review/review-shape.ts). GitLab is the system
// of record; `MrSnapshot` is a read-only projection of the MR at one head commit. Inline discussions
// and the review label are not carried over: EXT GitHostPort offers one bounded write, `comment`.

export interface MrRef {
  project: string
  iid: string
}

export interface ChangedFile {
  path: string
  diff: string
}

export interface MrSnapshot {
  project: string
  iid: string
  title: string
  author: string
  state: 'opened' | 'merged' | 'closed'
  draft: boolean
  headSha: string
  changedFiles: ChangedFile[]
}

export interface RiskFlag {
  area: string
  note: string
}

export interface FileFinding {
  path: string
  note: string
}

export interface ReviewNote {
  summary: string
  findings: FileFinding[]
  risks: RiskFlag[]
  escalate: boolean
  headSha: string
}
