import {
  LANGS,
  type CitationRef,
  type KbDocument,
  type KnowledgeBase,
  type Lang,
  type ResolvedCitation,
  type SearchHit,
  type SearchResult,
  type SourceKind,
  type TreeNode,
} from './contract'

// The **mock provider** (DESIGN-0003 §Frontend provider seam) — the demo's static, offline,
// deterministic realisation of the `KnowledgeBase` contract. It is the equivalent of the old demo's
// `src/kb/registry.js` + `loadDocs.js`, but behind the contract, so the reader/assistant are identical
// whether they run over this or the real BFF fetch provider. Trilingual bodies (one with a mermaid
// diagram) exercise compare mode + the renderer registry; a tiny lexical scorer backs search with real
// citations. No network, no model — the whole demo runs from this.

const ASOF = '2026-06-08T09:00:00Z'

// No hand-kept anchor list per document: the citation targets are the body's headings, derived by
// `sections()` below, so they cannot drift from what a citation resolves against.
const CORPUS: KbDocument[] = [
  {
    id: 'static:standards/git-convention',
    source: 'static',
    contentType: 'markdown',
    sourceLang: 'en',
    url: 'https://standards.example.com/git-convention',
    lastModified: '2026-05-30T10:00:00Z',
    asOf: ASOF,
    title: {
      de: 'Git-Konvention',
      en: 'Git convention',
      zh: 'Git 提交规范',
    },
    translations: { en: 'authoritative', de: 'ai-generated', zh: 'ai-generated' },
    body: {
      en: [
        '# Git convention',
        '',
        'Every change follows Conventional Commits and is reviewable on its own branch.',
        '',
        '## Commits',
        '',
        'A commit subject is `type(scope): summary`. The body explains *why*, not *what*.',
        '',
        '## AI contribution',
        '',
        'Every commit carries an `AI-Contribution: human | ai-reviewed | ai-auto` trailer. An `ai-auto` change may never reach a protected branch.',
      ].join('\n'),
      de: [
        '# Git-Konvention',
        '',
        'Jede Änderung folgt den Conventional Commits und ist auf einem eigenen Branch prüfbar.',
        '',
        '## Commits',
        '',
        'Ein Commit-Betreff ist `type(scope): Zusammenfassung`. Der Rumpf erklärt das *Warum*, nicht das *Was*.',
        '',
        '## AI contribution',
        '',
        'Jeder Commit trägt einen `AI-Contribution`-Trailer. Eine `ai-auto`-Änderung erreicht nie einen geschützten Branch.',
      ].join('\n'),
      zh: [
        '# Git 提交规范',
        '',
        '每次变更都遵循 Conventional Commits，并在独立分支上可审查。',
        '',
        '## Commits',
        '',
        '提交标题为 `type(scope): 摘要`。正文解释*为什么*，而不是*做了什么*。',
        '',
        '## AI contribution',
        '',
        '每个提交都带有 `AI-Contribution` 尾注。`ai-auto` 变更永远不能进入受保护分支。',
      ].join('\n'),
    },
  },
  {
    id: 'static:standards/branching',
    source: 'static',
    contentType: 'mermaid',
    sourceLang: 'en',
    url: 'https://standards.example.com/branch-management',
    lastModified: '2026-05-28T08:00:00Z',
    asOf: ASOF,
    title: {
      de: 'Branch-Verwaltung',
      en: 'Branch management',
      zh: '分支管理',
    },
    translations: { en: 'authoritative', de: 'ai-generated', zh: 'ai-generated' },
    body: {
      en: [
        '# Branch management',
        '',
        'We use Git Flow: features branch off `develop`, release through it, and only reviewed work reaches `main`.',
        '',
        '## Flow',
        '',
        '```mermaid',
        'flowchart LR',
        '  feature --> develop',
        '  develop --> main',
        '```',
        '',
        '## Protected branches',
        '',
        'An `ai-auto` change may not be pushed to a protected branch; a human reviews before any push.',
      ].join('\n'),
      de: [
        '# Branch-Verwaltung',
        '',
        'Wir nutzen Git Flow: Features zweigen von `develop` ab und nur geprüfte Arbeit erreicht `main`.',
        '',
        '## Flow',
        '',
        '```mermaid',
        'flowchart LR',
        '  feature --> develop',
        '  develop --> main',
        '```',
        '',
        '## Protected branches',
        '',
        'Eine `ai-auto`-Änderung darf nicht in einen geschützten Branch gepusht werden.',
      ].join('\n'),
      zh: [
        '# 分支管理',
        '',
        '我们使用 Git Flow：功能从 `develop` 分出，只有经过审查的工作才能进入 `main`。',
        '',
        '## Flow',
        '',
        '```mermaid',
        'flowchart LR',
        '  feature --> develop',
        '  develop --> main',
        '```',
        '',
        '## Protected branches',
        '',
        '`ai-auto` 变更不得推送到受保护分支。',
      ].join('\n'),
    },
  },
  {
    id: 'confluence:billing/sepa-mandate',
    source: 'confluence',
    contentType: 'markdown',
    sourceLang: 'en',
    url: 'https://confluence.team/billing/sepa-mandate',
    lastModified: '2026-06-06T08:00:00Z',
    asOf: ASOF,
    title: {
      de: 'SEPA-Mandat Export',
      en: 'SEPA mandate export',
      zh: 'SEPA 授权导出',
    },
    translations: { en: 'authoritative', de: 'ai-generated', zh: 'ai-generated' },
    body: {
      en: [
        '# SEPA mandate export',
        '',
        'Mandates are exported as part of the nightly billing run.',
        '',
        '## Nightly run',
        '',
        'The export job writes one file per mandate and uploads it to the bank gateway.',
        '',
        '## Troubleshooting',
        '',
        'A failed SEPA upload is retried with backoff; check the billing log for the mandate id.',
      ].join('\n'),
      de: [
        '# SEPA-Mandat Export',
        '',
        'Mandate werden im Rahmen des nächtlichen Rechnungslaufs exportiert.',
        '',
        '## Nightly run',
        '',
        'Der Export-Job schreibt eine Datei je Mandat und lädt sie zum Bank-Gateway hoch.',
        '',
        '## Troubleshooting',
        '',
        'Ein fehlgeschlagener SEPA-Upload wird mit Backoff wiederholt; prüfe das Billing-Log auf die Mandats-ID.',
      ].join('\n'),
      zh: [
        '# SEPA 授权导出',
        '',
        '授权在每晚的发票批处理过程中导出。',
        '',
        '## Nightly run',
        '',
        '导出作业为每个授权写一个文件，并上传到银行网关。',
        '',
        '## Troubleshooting',
        '',
        '上传失败的 SEPA 会以退避方式重试；在 billing 日志中查找授权 ID。',
      ].join('\n'),
    },
  },
  {
    id: 'confluence:finance/rechnung-lauf',
    source: 'confluence',
    contentType: 'markdown',
    sourceLang: 'de',
    url: 'https://confluence.team/finance/rechnung-lauf',
    lastModified: '2026-06-05T12:30:00Z',
    asOf: ASOF,
    title: {
      de: 'Rechnungslauf',
      en: 'Invoice run',
      zh: '发票批处理',
    },
    translations: { de: 'authoritative', en: 'ai-generated', zh: 'ai-generated' },
    body: {
      de: [
        '# Rechnungslauf',
        '',
        'Der Rechnungslauf erzeugt die monatlichen Rechnungen für alle Mandate.',
        '',
        '## Abrechnung',
        '',
        'Die Abrechnung bündelt offene Posten und schreibt sie in die SEPA-Lastschrift.',
      ].join('\n'),
      en: [
        '# Invoice run',
        '',
        'The invoice run produces the monthly invoices for all mandates.',
        '',
        '## Abrechnung',
        '',
        'Billing bundles open items and writes them into the SEPA direct debit.',
      ].join('\n'),
      zh: [
        '# 发票批处理',
        '',
        '发票批处理为所有授权生成每月发票。',
        '',
        '## Abrechnung',
        '',
        '结算汇总未结项并写入 SEPA 直接借记。',
      ].join('\n'),
    },
  },
]

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

// Section a body into (anchor, content) slices at ATX headings — the same anchor convention as the
// real index (the heading text), so a mock citation resolves exactly like a real one. A `#` line
// inside a fenced block (a mermaid or shell comment) is content, not a heading.
function sections(doc: KbDocument, lang: Lang): { anchor: string; content: string }[] {
  const body = doc.body[lang] ?? doc.body[doc.sourceLang] ?? ''
  const out: { anchor: string; content: string }[] = []
  let anchor = '(intro)'
  let lines: string[] = []
  const flush = (): void => {
    const content = lines.join('\n').trim()
    if (content) {
      out.push({ anchor, content })
    }
  }
  let fence: string | null = null
  for (const line of body.split('\n')) {
    // CommonMark fences: the closing one uses the opening's character, is at least as long, and
    // carries no info string.
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (f) {
      if (fence === null) {
        fence = f[1]
      } else if (f[1].startsWith(fence[0]) && f[1].length >= fence.length && !f[2].trim()) {
        fence = null
      }
    }
    const m = fence === null ? /^(#{1,6})\s+(.*\S)\s*$/.exec(line) : null
    if (m) {
      flush()
      anchor = m[2]
      lines = [m[2]]
    } else {
      lines.push(line)
    }
  }
  flush()
  return out
}

// A copy, so a consumer that mutates the document it was handed cannot change the corpus.
function strip(doc: KbDocument): KbDocument {
  return { ...doc }
}

// The static, offline KnowledgeBase. Deterministic: same query → same ranked hits → same citations.
export class MockKnowledgeBase implements KnowledgeBase {
  // The corpus is a parameter only so a spec can bring documents of its own; the app uses the default.
  constructor(private readonly corpus: readonly KbDocument[] = CORPUS) {}

  browse(): Promise<TreeNode[]> {
    const bySource = new Map<SourceKind, KbDocument[]>()
    for (const doc of this.corpus) {
      const list = bySource.get(doc.source) ?? []
      list.push(doc)
      bySource.set(doc.source, list)
    }
    const tree: TreeNode[] = [...bySource.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([source, docs]) => ({
        key: `source:${source}`,
        type: 'source',
        source,
        title: { de: source, en: source, zh: source },
        children: [...docs]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((doc) => ({
            key: doc.id,
            type: 'document' as const,
            source: doc.source,
            title: doc.title,
            documentId: doc.id,
          })),
      }))
    return Promise.resolve(tree)
  }

  getDocument(id: string): Promise<KbDocument> {
    const doc = this.corpus.find((d) => d.id === id)
    if (!doc) {
      return Promise.reject(new Error(`Document not found: ${id}`))
    }
    return Promise.resolve(strip(doc))
  }

  search(text: string, limit = 5): Promise<SearchResult> {
    const terms = tokenize(text)
    if (terms.length === 0) {
      return Promise.resolve({ chunks: [], asOf: ASOF })
    }
    const hits: SearchHit[] = []
    for (const doc of this.corpus) {
      // The citation anchor is always a **source-language** heading (stable, like the real index);
      // cross-lingual matching scores the *parallel* section in every language by ordinal, so a ZH
      // query finds a DE/EN doc yet still cites an anchor that resolves in the source language.
      // Headings are translated, so the ordinal is the only alignment there is; a language whose
      // section count differs from the source's cannot be aligned that way and contributes its title
      // only, rather than scoring some other section's text against this anchor.
      const byLang = LANGS.map((lang) => sections(doc, lang))
      const sourceSections = byLang[LANGS.indexOf(doc.sourceLang)]
      sourceSections.forEach((section, i) => {
        const haystack = LANGS.flatMap((lang, li) => {
          const parallel = byLang[li].length === sourceSections.length ? byLang[li][i].content : ''
          return tokenize(`${doc.title[lang]} ${parallel}`)
        })
        const score = terms.reduce(
          (acc, term) => acc + haystack.filter((t) => t === term).length,
          0,
        )
        if (score > 0) {
          hits.push({
            ref: { documentId: doc.id, anchor: section.anchor },
            source: doc.source,
            title: doc.title.en || doc.title[doc.sourceLang],
            snippet: section.content.slice(0, 200),
            score,
          })
        }
      })
    }
    const ranked = hits.toSorted((a, b) => b.score - a.score).slice(0, limit)
    return Promise.resolve({ chunks: ranked, asOf: ASOF })
  }

  async resolveCitation(ref: CitationRef): Promise<ResolvedCitation> {
    const doc = this.corpus.find((d) => d.id === ref.documentId)
    if (!doc) {
      throw new Error(`Citation not resolvable: ${ref.documentId}`)
    }
    const section = sections(doc, doc.sourceLang).find((s) => s.anchor === ref.anchor)
    if (!section) {
      throw new Error(`Citation not resolvable: ${ref.documentId}#${ref.anchor}`)
    }
    return { document: strip(doc), anchor: section.anchor, snippet: section.content }
  }
}
