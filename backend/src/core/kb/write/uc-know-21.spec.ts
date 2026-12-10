import { ucScenario } from '../../testing/uc-scenario'
import { GitLabSourceReader, type GitLabKbConfig } from '../gitlab-source-reader'
import { InMemoryKbStore } from '../in-memory-kb-store'
import { KbIngestor } from '../kb-ingestor'
import { runMechanicalChecks } from './checks/run-checks'
import { KbStoreWriteCorpus } from './write-corpus'

// `UC-KNOW-21`, "The wiki carries the ingested text and links back" (ruling D13 of 2026-10-15).
//
// Driven through the real ingestion: the GitLab reader over a fake GitLab API, the ingestor writing
// into a store, the write corpus reading that store, and the mechanical checks a draft of the
// project wiki passes. The only fake is the GitLab API, which is the input of the case.

const PROJECT = 'workbench-demo/ai-workbench'
const API = `https://git.example/api/v4/projects/${encodeURIComponent(PROJECT)}`
const RUNBOOK = 'docs/runbooks/deploy.md'
const RULE = 'Every deploy runs the schema migration before the new pods start.'

const config: GitLabKbConfig = {
  baseUrl: 'https://git.example',
  projects: [PROJECT],
  token: 'glpat-test',
  branch: 'main',
  concurrency: 1,
  declaration: { ingested: [], excluded: [] },
}

// The routes the reader asks for, and every request it made with its method.
function gitlab(): { fetch: typeof fetch; methods: string[] } {
  const routes: Record<string, { body: string; raw?: boolean }> = {
    [`${API}/repository/commits?ref_name=main&per_page=1`]: {
      body: JSON.stringify([{ id: 'sha-1', committed_date: '2026-10-01T08:00:00Z' }]),
    },
    [`${API}/repository/tree`]: { body: JSON.stringify([{ path: RUNBOOK, type: 'blob' }]) },
    [`${API}/repository/files/${encodeURIComponent(RUNBOOK)}/raw`]: {
      body: `# Deploy\n\n${RULE}\n`,
      raw: true,
    },
    [`${API}/repository/commits?path=${encodeURIComponent(RUNBOOK)}`]: {
      body: JSON.stringify([{ committed_date: '2026-10-01T08:00:00Z' }]),
    },
  }
  const methods: string[] = []
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    methods.push(init?.method ?? 'GET')
    const match = Object.entries(routes)
      .filter(([prefix]) => url.startsWith(prefix))
      .sort(([a], [b]) => b.length - a.length)[0]?.[1]
    return Promise.resolve(
      match ? new Response(match.body, { status: 200 }) : new Response('nf', { status: 404 }),
    )
  }
  return { fetch: fn as typeof fetch, methods }
}

ucScenario(
  {
    uc: 'UC-KNOW-21',
    anchor: 'f269807b',
    scenario: 'The wiki carries the ingested text and links back',
  },
  async () => {
    // Given a document tree that the ingestion reads / When the ingestion writes into L5.
    const api = gitlab()
    const store = new InMemoryKbStore()
    await new KbIngestor(store, new GitLabSourceReader(config, api.fetch)).ingestAll()

    // Then the ingestion runs one way: the reader only reads the repository.
    expect(api.methods.length).toBeGreaterThan(0)
    expect(new Set(api.methods)).toEqual(new Set(['GET']))

    // And the wiki links back to the source: the stored document names the file it came from.
    const stored = await store.get('gitlab:workbench-demo/ai-workbench/docs/runbooks/deploy')
    expect(stored?.url).toBe(`https://git.example/${PROJECT}/-/blob/main/${RUNBOOK}`)

    // And the wiki carries no second hand-written copy: a draft of the project wiki that copies the
    // runbook's line is refused by the duplicate check, even in the same layer.
    const corpus = await new KbStoreWriteCorpus(store).pages([PROJECT])
    const findings = runMechanicalChecks({
      drafted: [
        {
          wiki: PROJECT,
          path: 'operations/deploy.md',
          layer: 'L5',
          content: `# Deploy notes\n\n${RULE}\n`,
        },
      ],
      corpus,
    })
    expect(findings.filter((finding) => finding.check === 'literal-duplicate')).toEqual([
      expect.objectContaining({
        page: 'operations/deploy.md',
        detail: expect.stringContaining('ingested repository document "docs/runbooks/deploy"'),
      }),
    ])
  },
)
