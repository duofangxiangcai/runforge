import type { Prompt } from './prompt-shape'

// The persistence port (DESIGN-0023 §Faces — "a repository over the `prompt` table on `core/db`").
// `core/prompts` depends only on this interface; the demo binds the in-memory implementation below,
// a real deployment binds a pooled-Postgres repository behind the same port. This is the only seam in
// an intentionally tiny service — the lookup/fallback/cache logic above it never changes.
//
// Read-only by design: the service never writes prompts (authoring is external — DB / GitLab /
// files). `byEntryPoint` returns every locale row for an entry point so the caller resolves
// the requested locale or the `en` fallback from one fetch.
export interface PromptRepository {
  byEntryPoint(entryPoint: string): readonly Prompt[]
  // Number of distinct governed prompt rules — one per entry point, locale variants collapsed (the
  // same template in en/de/zh counts once). Backs the AI-Ops "ruleset" KPI (#12). Sync, like the rest
  // of the port (the Postgres binding serves it from its in-memory snapshot).
  ruleCount(): number
}

// In-memory store standing in for the `prompt` table in the demo (the build is mock/in-session). It
// is seeded once at boot from the external-maintenance corpus below; a real deployment drops the seed
// and reads the team Postgres instead.
export class InMemoryPromptRepository implements PromptRepository {
  private readonly rows: Prompt[]

  constructor(rows: readonly Prompt[] = seedPrompts()) {
    this.rows = [...rows]
  }

  byEntryPoint(entryPoint: string): readonly Prompt[] {
    return this.rows.filter((r) => r.entryPoint === entryPoint)
  }

  ruleCount(): number {
    return new Set(this.rows.map((r) => r.entryPoint)).size
  }
}

// The demo `prompt` rows — what an external maintenance process (direct DB edit, or a sync from
// GitLab/files) would have populated. Every entry point has the authoritative `en`; some add
// `zh`/`de`, and some omit them deliberately so the `en` fallback is exercised end to end. The
// provenance fields (`updatedBy`/`source`/`updatedAt`) model the change-control story of §Risks.
export function seedPrompts(): Prompt[] {
  const at = '2026-06-01T09:00:00Z'
  return [
    // diagramming (DESIGN-0007) — full trilingual coverage.
    {
      entryPoint: 'diagram',
      locale: 'en',
      content:
        'You produce Mermaid diagrams from a description. Emit only a fenced ```mermaid block; no prose.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'diagram',
      locale: 'de',
      content:
        'Erzeuge Mermaid-Diagramme aus einer Beschreibung. Gib nur einen ```mermaid-Block aus; kein Fließtext.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'diagram',
      locale: 'zh',
      content: '根据描述生成 Mermaid 图。只输出一个 ```mermaid 代码块，不要其它说明文字。',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
    // test generation (REQ-0017 executor) — en + zh; de falls back to en.
    {
      entryPoint: 'test-gen',
      locale: 'en',
      content:
        'Given a diff, write focused unit tests for the new behaviour. Follow the repo testing standard.',
      updatedAt: at,
      updatedBy: 'qa-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'test-gen',
      locale: 'zh',
      content: '根据 diff 为新行为编写聚焦的单元测试，遵循仓库的测试规范。',
      updatedAt: at,
      updatedBy: 'qa-team',
      source: 'gitlab',
    },
    // code review (DESIGN-0004) — en only; zh/de fall back to en.
    {
      entryPoint: 'code-review',
      locale: 'en',
      content:
        'Review this merge request for correctness, security and style. Cite file and line for each finding.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
    // commit message (REQ-0015 binding) — en + de.
    {
      entryPoint: 'commit',
      locale: 'en',
      content:
        'Write a Conventional Commits subject and a short body for this diff. Imperative mood; no trailing period.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'db',
    },
    {
      entryPoint: 'commit',
      locale: 'de',
      content:
        'Schreibe eine Conventional-Commits-Betreffzeile und einen kurzen Text für diesen Diff. Imperativ; kein Schlusspunkt.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'db',
    },
    // ticket-create assist (DESIGN-0008 / REQ-0025) — full trilingual coverage (DE↔CN relay).
    {
      entryPoint: 'ticket-create-assist',
      locale: 'en',
      content:
        'Help the user draft a cross-border relay ticket: a clear title and a structured, translatable description.',
      updatedAt: at,
      updatedBy: 'relay-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'ticket-create-assist',
      locale: 'de',
      content:
        'Hilf der Nutzerin, ein grenzüberschreitendes Relay-Ticket zu verfassen: klarer Titel, strukturierte, übersetzbare Beschreibung.',
      updatedAt: at,
      updatedBy: 'relay-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'ticket-create-assist',
      locale: 'zh',
      content: '帮助用户起草跨境中转工单：清晰的标题，以及结构化、可翻译的描述。',
      updatedAt: at,
      updatedBy: 'relay-team',
      source: 'gitlab',
    },
    // KB assistant (REQ-0006) — en + zh.
    {
      entryPoint: 'kb-assistant',
      locale: 'en',
      content:
        'Answer from the retrieved knowledge chunks only. Cite each claim with its source anchor; say so if unknown.',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
    {
      entryPoint: 'kb-assistant',
      locale: 'zh',
      content: '只根据检索到的知识片段作答，并为每条结论标注来源锚点；若无法回答请明确说明。',
      updatedAt: at,
      updatedBy: 'platform-team',
      source: 'gitlab',
    },
  ]
}
