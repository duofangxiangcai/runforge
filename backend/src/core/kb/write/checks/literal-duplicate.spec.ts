import { checkLiteralDuplicate } from './literal-duplicate'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// Two rule lines that both clear the "could carry a rule" bar (at least 20 normalized characters and
// at least 4 words), so a test that expects a finding is never accidentally passing the length gate
// instead of the comparison.
const RECORD_RULE = 'Every write path to L2, L3 and L5 owes a code-path record.'
const MIRROR_RULE = 'A mirrored page is exempt from the guideline checks.'

function page(overrides: Partial<CorpusPage>): CorpusPage {
  return {
    wiki: 'general-wiki',
    path: 'general/coding-style',
    layer: 'L3',
    content: '',
    ...overrides,
  }
}

// The ordering test asserts a sequence, so each finding is reduced to the two things that identify
// it: which of the two rule lines it is about, and which other page it names. Reading those out of
// `detail` rather than comparing the whole string keeps the test off the exact wording.
function shape(finding: MechanicalFinding): string {
  const line = finding.detail.includes('mirrored') ? 'mirror' : 'record'
  const other = finding.detail.includes('general/one') ? 'general/one' : 'memory/two'
  return `${finding.page} ${line} ${other}`
}

describe('checkLiteralDuplicate', () => {
  describe('a rule line in two layers', () => {
    it('flags a drafted L5 page that repeats an L3 rule line', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/sampleapp/notes',
            layer: 'L5',
            content: `Intro.\n\n${RECORD_RULE}\n`,
          }),
        ],
        [page({ path: 'general/write-path', layer: 'L3', content: `${RECORD_RULE}\n` })],
      )
      expect(findings).toHaveLength(1)
      expect(findings[0].check).toBe('literal-duplicate')
      expect(findings[0].page).toBe('projects/sampleapp/notes')
    })

    it('names the other page and its layer in the detail, so the agent can decide', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/sampleapp/notes', layer: 'L5', content: RECORD_RULE })],
        [page({ path: 'general/write-path', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings[0].detail).toContain('general/write-path')
      expect(findings[0].detail).toContain('L3')
    })

    // `UC-KNOW-28`'s second scenario in one assertion: "the harness picks no canonical copy". The
    // absence is the content of the scenario, so it is asserted as an absence of any field that
    // could hold a choice rather than as a value.
    it('produces a finding with exactly the keys check, page and detail and no canonical choice', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/sampleapp/notes', layer: 'L5', content: RECORD_RULE })],
        [page({ path: 'general/write-path', layer: 'L3', content: RECORD_RULE })],
      )
      expect(Object.keys(findings[0]).sort()).toEqual(['check', 'detail', 'page'])
    })

    it('flags a duplicate across two wikis, which is the L2 against L3 case', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            wiki: 'sampleapp-core',
            path: 'guidelines/rules',
            layer: 'L2',
            content: RECORD_RULE,
          }),
        ],
        [
          page({
            wiki: 'general-wiki',
            path: 'guidelines/rules',
            layer: 'L3',
            content: RECORD_RULE,
          }),
        ],
      )
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('general-wiki')
    })
  })

  describe('normalization', () => {
    it('matches across casing alone', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE.toUpperCase() })],
        [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE.toLowerCase() })],
      )
      expect(findings).toHaveLength(1)
    })

    it('matches across a run of whitespace, including a tab and a leading indent', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: '   Every write\tpath  to  L2, L3 and L5 owes a code-path record.  ',
          }),
        ],
        [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toHaveLength(1)
    })

    it('matches a CRLF page against an LF page', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: `${RECORD_RULE}\r\n` })],
        [page({ path: 'general/b', layer: 'L3', content: `${RECORD_RULE}\n` })],
      )
      expect(findings).toHaveLength(1)
    })

    // Built from code points rather than written out: this repository forbids the wide dashes in
    // its own files, and two of them are exactly the variants under test.
    it('maps every dash variant onto the ASCII hyphen', () => {
      const dashCodePoints = [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0x002d]
      for (const codePoint of dashCodePoints) {
        const dash = String.fromCodePoint(codePoint)
        const findings = checkLiteralDuplicate(
          [
            page({
              path: 'projects/a',
              layer: 'L5',
              content: `The code${dash}path record is owed here.`,
            }),
          ],
          [page({ path: 'general/b', layer: 'L3', content: 'The code-path record is owed here.' })],
        )
        expect(findings).toHaveLength(1)
      }
    })

    // The boundary of the normalization, asserted rather than left to be discovered: it unifies dash
    // VARIANTS, not the author's choice between hyphenating a compound and spacing it. The corpus
    // says twice that the mechanical check misses the reworded rule and puts the weight on the forced
    // human confirmation for every L3 change instead
    // (know-knowledge-and-context-architecture.md:69-72, :956-958).
    it('does not match a hyphenated compound against its spaced form', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: 'The code path record is owed here.' })],
        [page({ path: 'general/b', layer: 'L3', content: 'The code-path record is owed here.' })],
      )
      expect(findings).toEqual([])
    })

    it('does not match a line that differs by one word', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: 'Every write path to L2 and L5 owes a code-path record.',
          }),
        ],
        [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toEqual([])
    })
  })

  describe('what is not compared', () => {
    it('ignores a shared ATX heading', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: '### The record every write path owes\n',
          }),
        ],
        [
          page({
            path: 'general/b',
            layer: 'L3',
            content: '### The record every write path owes\n',
          }),
        ],
      )
      expect(findings).toEqual([])
    })

    it('ignores a line inside a fenced code block on the drafted page', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: `\`\`\`md\n${RECORD_RULE}\n\`\`\`\n` })],
        [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toEqual([])
    })

    it('ignores a line inside a fenced code block on the corpus page', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE })],
        [page({ path: 'general/b', layer: 'L3', content: `~~~\n${RECORD_RULE}\n~~~\n` })],
      )
      expect(findings).toEqual([])
    })

    it('produces nothing for a page whose whole body is one unclosed code fence', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: `\`\`\`\n${RECORD_RULE}\n${MIRROR_RULE}\n`,
          }),
        ],
        [page({ path: 'general/b', layer: 'L3', content: `${RECORD_RULE}\n${MIRROR_RULE}\n` })],
      )
      expect(findings).toEqual([])
    })

    it('compares a line again once the fence is closed', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: `\`\`\`\nnoise\n\`\`\`\n\n${RECORD_RULE}\n`,
          }),
        ],
        [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toHaveLength(1)
    })

    // Four words but 16 normalized characters, so this line fails only the length gate.
    it('ignores a shared line shorter than 20 normalized characters', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: 'see also the ops' })],
        [page({ path: 'general/b', layer: 'L3', content: 'See also the ops' })],
      )
      expect(findings).toEqual([])
    })

    it('compares a line of exactly 20 normalized characters', () => {
      const line = 'the ops page is here'
      expect(line).toHaveLength(20)
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: line })],
        [page({ path: 'general/b', layer: 'L3', content: line })],
      )
      expect(findings).toHaveLength(1)
    })

    it('ignores a shared line with fewer than four words', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: 'authorization-token verification incomplete',
          }),
        ],
        [
          page({
            path: 'general/b',
            layer: 'L3',
            content: 'Authorization-token verification incomplete',
          }),
        ],
      )
      expect(findings).toEqual([])
    })

    it('ignores the front matter block, so a shared front-matter line is no duplicate', () => {
      const frontMatter = ['---', 'summary: this rule is recorded for the general layer', '---', '']
      const findings = checkLiteralDuplicate(
        [
          page({
            path: 'projects/a',
            layer: 'L5',
            content: [...frontMatter, 'Local notes.'].join('\n'),
          }),
        ],
        [
          page({
            path: 'general/b',
            layer: 'L3',
            content: [...frontMatter, RECORD_RULE].join('\n'),
          }),
        ],
      )
      expect(findings).toEqual([])
    })
  })

  describe('who is compared with whom', () => {
    // "One token in two layers" (know-knowledge-and-context-architecture.md:813-815). Two pages
    // inside one layer are somebody else's business: within a layer a repeated line is a style
    // matter, and flagging it would fill the list with findings nobody acts on.
    it('does not flag two L5 pages that share a line', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE })],
        [page({ path: 'projects/b', layer: 'L5', content: RECORD_RULE })],
      )
      expect(findings).toEqual([])
    })

    // Re-drafting an unchanged page must produce nothing. The recorded layer is deliberately
    // different from the drafted one here, so the test fails if the identity is only inferred from
    // the layer comparison: a page whose layer moved would otherwise report every one of its own
    // lines against itself.
    it('never compares a page against its own entry, matched by wiki and path', () => {
      const findings = checkLiteralDuplicate(
        [page({ wiki: 'w', path: 'guidelines/rules', layer: 'L5', content: RECORD_RULE })],
        [page({ wiki: 'w', path: 'guidelines/rules', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toEqual([])
    })
  })

  describe('how many findings, and in which order', () => {
    it('reports one finding per other page when the line sits in two other layers', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE })],
        [
          page({ path: 'general/one', layer: 'L3', content: RECORD_RULE }),
          page({ path: 'memory/two', layer: 'L1', content: RECORD_RULE }),
        ],
      )
      expect(findings.map(shape)).toEqual([
        'projects/a record general/one',
        'projects/a record memory/two',
      ])
    })

    it('reports one finding per duplicated line on one drafted page', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: `${RECORD_RULE}\n\n${MIRROR_RULE}\n` })],
        [page({ path: 'general/one', layer: 'L3', content: `${MIRROR_RULE}\n\n${RECORD_RULE}\n` })],
      )
      expect(findings.map(shape)).toEqual([
        'projects/a record general/one',
        'projects/a mirror general/one',
      ])
    })

    it('reports a line repeated inside the drafted page once per other page', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: `${RECORD_RULE}\n\n${RECORD_RULE}\n` })],
        [page({ path: 'general/one', layer: 'L3', content: RECORD_RULE })],
      )
      expect(findings).toHaveLength(1)
    })

    it('orders findings by drafted page, then line, then corpus page', () => {
      const findings = checkLiteralDuplicate(
        [
          page({ path: 'projects/a', layer: 'L5', content: `${RECORD_RULE}\n\n${MIRROR_RULE}\n` }),
          page({ path: 'projects/b', layer: 'L5', content: RECORD_RULE }),
        ],
        [
          page({ path: 'general/one', layer: 'L3', content: `${RECORD_RULE}\n\n${MIRROR_RULE}\n` }),
          page({ path: 'memory/two', layer: 'L1', content: RECORD_RULE }),
        ],
      )
      expect(findings.map(shape)).toEqual([
        'projects/a record general/one',
        'projects/a record memory/two',
        'projects/a mirror general/one',
        'projects/b record general/one',
        'projects/b record memory/two',
      ])
    })
  })

  describe('empty and degenerate input', () => {
    it('produces nothing for an empty corpus', () => {
      const findings = checkLiteralDuplicate(
        [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE })],
        [],
      )
      expect(findings).toEqual([])
    })

    it('produces nothing for an empty draft', () => {
      expect(
        checkLiteralDuplicate([], [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })]),
      ).toEqual([])
    })

    it('produces nothing when both sides are empty', () => {
      expect(checkLiteralDuplicate([], [])).toEqual([])
    })

    it('produces nothing for an empty page body on either side', () => {
      expect(
        checkLiteralDuplicate(
          [page({ path: 'projects/a', layer: 'L5', content: '' })],
          [page({ path: 'general/b', layer: 'L3', content: RECORD_RULE })],
        ),
      ).toEqual([])
      expect(
        checkLiteralDuplicate(
          [page({ path: 'projects/a', layer: 'L5', content: RECORD_RULE })],
          [page({ path: 'general/b', layer: 'L3', content: '   \n\n\t\n' })],
        ),
      ).toEqual([])
    })
  })

  // `UC-KNOW-21`: a document the ingestion read out of the project's code repository is the
  // canonical copy whatever layer the wiki page sits in, so the one-layer skip does not apply.
  describe('an ingested repository document', () => {
    const ingested = page({
      wiki: 'workbench-demo/ai-workbench',
      path: 'docs/runbooks/deploy',
      layer: 'L5',
      content: RECORD_RULE,
      ingested: true,
    })

    it('flags a wiki page in the same layer that copies its line, and names the document', () => {
      const findings = checkLiteralDuplicate(
        [
          page({
            wiki: 'workbench-demo/ai-workbench',
            path: 'docs/runbooks/deploy',
            layer: 'L5',
            content: RECORD_RULE,
          }),
        ],
        [ingested],
      )
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('ingested repository document "docs/runbooks/deploy"')
    })

    it('says nothing about a wiki page that does not copy it', () => {
      expect(
        checkLiteralDuplicate(
          [
            page({
              wiki: 'workbench-demo/ai-workbench',
              path: 'notes',
              layer: 'L5',
              content: MIRROR_RULE,
            }),
          ],
          [ingested],
        ),
      ).toEqual([])
    })
  })
})
