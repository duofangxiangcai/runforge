// E2E stub model upstream (P7-E2E-2). A scripted, deterministic OpenAI-compatible
// `/v1/chat/completions` (SSE, tool calls) that MGW reaches as the route pair `e2e-stub:author` /
// `e2e-stub:reviewer` (seed-dev-routes.ts `--e2e`). It proves the engine / runtime / gates / frontend
// chain without a model credential; it says NOTHING about real model quality.
//
// It recognises who asks from the request itself (the opencode inner-loop prompts, the guide heading VEX
// puts first in the Attempt prompt, the panel reviewer's system prompt) and answers with the minimal
// deliverable the station's Compilers / Checks accept, written by ONE bash tool call (files, journal,
// git commit with the AI-Contribution trailer), then a short final text.
//
// Reviewer verdicts are configurable per call, re-read on every request (no restart):
//   E2E_STUB_CONFIG=/path/config.json   {"red": ["lane:fidelity", "inner"]}   (default: all green)
//
// Run from backend/ with required env/DB (listens on 127.0.0.1 only):
//   E2E_STUB_PORT=18089 npx ts-node --transpile-only src/runtime/mgw/e2e-stub-upstream.ts
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

type Obj = Record<string, unknown>
interface Msg {
  role: string
  content?: unknown
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
  tool_call_id?: string
}
export type Turn = { text: string } | { tool: { name: string; args: Obj } }

const textOf = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .map((p) =>
            p && typeof p === 'object' && typeof (p as Obj).text === 'string'
              ? String((p as Obj).text)
              : '',
          )
          .join('\n')
      : ''

function config(): { red: string[] } {
  const p = process.env.E2E_STUB_CONFIG
  if (!p) return { red: [] }
  try {
    const v = JSON.parse(readFileSync(p, 'utf8')) as { red?: unknown }
    return { red: Array.isArray(v.red) ? v.red.map(String) : [] }
  } catch {
    return { red: [] }
  }
}
const isRed = (who: string): boolean => config().red.includes(who)

// ---------------------------------------------------------------- deliverables (filled per agent)

/** One shell command that writes `files` (base64, no quoting issues), the journal, and commits. */
export function writeAndCommit(o: Output): string {
  const { files, journal, message } = o
  const lines = ['set -e']
  for (const [path, content] of Object.entries(files)) {
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (dir) lines.push(`mkdir -p '${dir}'`)
    lines.push(`printf '%s' '${Buffer.from(content).toString('base64')}' | base64 -d > '${path}'`)
  }
  lines.push(
    `mkdir -p .harness && printf '%s' '${Buffer.from(JSON.stringify(journal)).toString('base64')}' | base64 -d > .harness/journal.json`,
  )
  if (o.post) lines.push(o.post)
  lines.push('git add -A') // .harness/ is in .git/info/exclude; the runner strips it anyway
  lines.push(
    `git -c user.name=e2e-stub -c user.email=e2e-stub@invalid commit -q -F - <<'E2E_MSG'\n${message}\n\nAI-Contribution: ai-auto\nE2E_MSG`,
  )
  lines.push('echo e2e-stub: written')
  return lines.join('\n')
}

export interface Output {
  files: Record<string, string>
  journal: Obj[]
  message: string
  /** shell run after the files are written, before the commit (e.g. fill in the ticket key) */
  post?: string
}

// The ticket key VEX mounts as the first line of .harness/ticket.md: `# <system> <key>`.
const TICKET_KEY = `$(head -1 .harness/ticket.md | awk '{print $3}')`

// Minimal deliverables for the sample repository (workbench-demo/sample-repo, a dependency-free Node TodoList;
// the ticket asks for remove(id)). Station contracts: P7-E2E-2 ledger §contracts.
const TRIAGE: Output = {
  files: {
    'toolchain/profile.json':
      JSON.stringify(
        {
          outcome: 'extend',
          reason:
            'package.json is the only build marker: Node with node:test, no dependencies. build/lint/typecheck/format run scripts/check.js. mutation: no mutation tool in this repository.',
          commands: {
            install: 'npm ci --offline --no-audit --no-fund',
            build: 'node scripts/check.js build',
            test: 'node --test',
            lint: 'node scripts/check.js lint',
            typecheck: 'node scripts/check.js typecheck',
            format: 'node scripts/check.js format',
            coverage: 'node --test --experimental-test-coverage',
            mutation: 'echo "mutation: no mutation tool configured (skipped)"',
          },
          evidence: {
            install: ['package.json'],
            build: ['package.json'],
            test: ['package.json'],
            lint: ['package.json'],
            typecheck: ['package.json'],
            format: ['package.json'],
            coverage: ['package.json'],
            mutation: ['none: no mutation tool'],
          },
          image: {
            name: 'node22',
            features: [{ name: 'base' }, { name: 'node', env: { VERSION: '22.11.0' } }],
          },
          newFeatures: [],
        },
        null,
        2,
      ) + '\n',
  },
  journal: [
    { kind: 'progress', read: '.harness/inputs/evidence.json' },
    { kind: 'summary', text: 'toolchain/profile.json written (e2e stub)' },
  ],
  message: 'chore(toolchain): triage profile',
}

const AUTHOR: Output = {
  files: {
    'toolchain/image/images/node22.json':
      JSON.stringify(
        {
          base: '${BASE_REGISTRY}/library/debian:bookworm-slim',
          features: [{ name: 'base' }, { name: 'node', env: { VERSION: '22.11.0' } }],
        },
        null,
        2,
      ) + '\n',
  },
  journal: [{ kind: 'summary', text: 'image declaration written (e2e stub)' }],
  message: 'chore(toolchain): image declaration',
}

const SPEC_ID = 'SPEC-TODO-1'
const SPEC: Output = {
  files: {
    [`spec/${SPEC_ID}.md`]: `# ${SPEC_ID}\nVersion: 1\nTicket: __TICKET__\n\nWhen a caller removes an item by its id, the TodoList shall delete that item and return it.\nIf no item carries the given id, then the TodoList shall throw an error with the message no item followed by the id.\n`,
    [`spec/${SPEC_ID}.feature`]: `Feature: ${SPEC_ID}\n\n  Scenario: remove an existing item by id\n    # literal-input: 1\n    # literal-expected: {"id": 1, "title": "a", "done": false}\n    Given a TodoList with the items "a" and "b"\n    When the item with id 1 is removed\n    Then the removed item is returned and only "b" stays\n`,
    'spec/use-cases.md':
      '- UC-1: a caller removes the item with id 1 from a list of two items and one item stays\n',
    'spec/edge-cases.md':
      '- EC-1: removing an id that no item carries throws an error naming that id\n',
    'spec/reviewer-notes.md':
      '## Scope\nThe set covers removing one item by its id.\n\n## Sources\n- `src/index.js` (`TodoList.add`): each item gets a numeric id and is kept in one array\n\n## Open points\nNone.\n',
  },
  post: `sed -i "s/__TICKET__/${TICKET_KEY}/" spec/${SPEC_ID}.md`,
  journal: [
    { kind: 'progress', read: '.harness/ticket.md' },
    { kind: 'progress', read: 'src/index.js' },
    { kind: 'summary', text: `${SPEC_ID} written (e2e stub)` },
  ],
  message: 'docs(spec): remove an item by id',
}

const PLAN: Output = {
  files: {
    'plan/plan.md': `# PLAN-TODO-1\nVersion: 1\n\n## Considered options\n| Option | Complexity | Performance | Change cost | Learnability |\n|---|---|---|---|---|\n| find-splice | low, one index lookup | linear scan, in place | one method | familiar idiom |\n| filter-array | low, one filter call | linear scan, new array | one method | familiar idiom |\n\n## Decision outcome\nChosen: find-splice\nBecause: The splice option returns the removed item directly. It keeps the existing array storage.\n\n## Sanity check\n- Fulfills every spec: yes — remove deletes the item with the id and throws for an unknown id.\n- Follows established conventions: yes — the error wording matches complete.\n- Benefits justify the cost: yes — one short method with two tests.\n\n## Implementation strategy\nStrategy: vertical-slice\nSource: station-1 default strategy\n\n## Module cut\nOne module, because the change touches one class and its test file.\n\n## Open facts\n\n## Pointers for station 2\n- \`src/index.js\` (\`TodoList\`): holds the items array.\n`,
    'plan/contract.md': `# CONTRACT-TODO-1\nVersion: 1\nCut from: PLAN-TODO-1 v1\n\n| Module | Fulfills | Exposes | Verified by | Depends on | Paths |\n|---|---|---|---|---|---|\n| todo-remove | ${SPEC_ID} v1 | \`TodoList.remove(id)\` | remove an existing item by id | — | src/index.js, test/todo.test.js |\n`,
  },
  journal: [
    { kind: 'progress', read: '.harness/inputs/spec.json' },
    { kind: 'summary', text: 'plan and contract written (e2e stub)' },
  ],
  message: 'docs(plan): remove an item by id',
}

const SELF_REVIEW =
  'SELF-REVIEW {"steps": ["sanity-check", "tests-written", "implementation", "self-review"], "reviewedFiles": ["src/index.js", "test/todo.test.js"]}'
// Run with node from stdin (base64, so nothing needs shell quoting): remove() before open(), three tests appended.
const IMPLEMENT_JS = `
const fs = require('fs')
const src = 'src/index.js'
let s = fs.readFileSync(src, 'utf8')
if (!s.includes('remove(id)')) {
  s = s.replace('\\n  open() {', [
    '',
    '  remove(id) {',
    '    const at = this.items.findIndex((i) => i.id === id)',
    "    if (at < 0) throw new Error('no item ' + id)",
    '    return this.items.splice(at, 1)[0]',
    '  }',
    '',
    '  open() {',
  ].join('\\n'))
  fs.writeFileSync(src, s)
}
fs.appendFileSync('test/todo.test.js', [
  '',
  "test('remove returns the item and keeps the others', () => {",
  '  const list = new TodoList()',
  "  const a = list.add('a')",
  "  list.add('b')",
  "  assert.deepEqual(list.remove(a.id), { id: 1, title: 'a', done: false })",
  "  assert.deepEqual(list.open().map((i) => i.title), ['b'])",
  '})',
  '',
  "test('EC-1: remove rejects an unknown id', () => {",
  '  assert.throws(() => new TodoList().remove(42), /no item 42/)',
  '})',
  '',
  "test('add after remove gets a new id', () => {",
  '  const list = new TodoList()',
  "  list.remove(list.add('a').id)",
  "  assert.equal(list.add('b').id, 2)",
  '})',
  '',
].join('\\n'))
`
const IMPLEMENT: Output = {
  files: {},
  post: `printf '%s' '${Buffer.from(IMPLEMENT_JS).toString('base64')}' | base64 -d | node -`,
  journal: [
    { kind: 'progress', read: 'src/index.js' },
    { kind: 'progress', body: SELF_REVIEW },
    { kind: 'summary', text: 'TodoList.remove(id) with three tests (e2e stub)' },
  ],
  message: `feat(todo): remove an item by id\n\n${SELF_REVIEW}`,
}

/** Guide heading prefix (first `# ` line of the Attempt prompt) → deliverable. */
export const DELIVERABLES: Array<[string, Output]> = [
  ['Toolchain triage', TRIAGE],
  ['Toolchain author', AUTHOR],
  ['Station 0', SPEC],
  ['Station 1', PLAN],
  ['Station 2', IMPLEMENT],
]

// ---------------------------------------------------------------- the script

const COORDINATOR = 'You coordinate this work.'
const INNER_REVIEWER = 'You review an Agent'

function headingOf(prompt: string): string | null {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(prompt)
  return m ? m[1] : null
}

/** The next turn for a chat request. Exported for the selfcheck. */
export function script(body: Obj): Turn {
  const messages = (Array.isArray(body.messages) ? body.messages : []) as Msg[]
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => textOf(m.content))
    .join('\n')
  const users = messages.filter((m) => m.role === 'user').map((m) => textOf(m.content))
  const firstUser = users[0] ?? ''
  const assistantCalls = messages.filter(
    (m) => m.role === 'assistant' && m.tool_calls?.length,
  ).length
  const lastTool = [...messages].reverse().find((m) => m.role === 'tool')
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0

  // opencode's title / summary helpers and anything without tools that is not a reviewer
  if (
    /title generator|generate a title|summar(y|ize) (of )?(this|the) conversation/i.test(system) &&
    !system.includes(COORDINATOR)
  ) {
    return { text: 'E2E stub session' }
  }

  // inner-loop coordinator: author → reviewer → reply with the reviewer's answer
  if (system.includes(COORDINATOR)) {
    if (assistantCalls === 0)
      return {
        tool: {
          name: 'task',
          args: { description: 'author', prompt: firstUser, subagent_type: 'author' },
        },
      }
    if (assistantCalls === 1) {
      return {
        tool: {
          name: 'task',
          args: {
            description: 'inner reviewer pass',
            prompt:
              'Review the files the author committed (git show --stat HEAD) and .harness/out/.',
            subagent_type: 'reviewer',
          },
        },
      }
    }
    return { text: textOf(lastTool?.content).trim() || 'PASS' }
  }

  // inner-loop reviewer (read-only)
  if (system.includes(INNER_REVIEWER)) {
    return {
      text: isRed('inner')
        ? 'FAIL\n.harness/out: e2e stub configured red'
        : 'PASS\nE2E stub reviewer: nothing to add.',
    }
  }

  // panel reviewer (in-process, purpose panel-review): filled by panelAnswer
  const panel = panelAnswer(system, users.join('\n'))
  if (panel !== null) return { text: panel }

  // a Pod author: guide heading → deliverable, one bash call, then a final text
  const heading = headingOf(firstUser)
  const d = heading ? DELIVERABLES.find(([prefix]) => heading.startsWith(prefix))?.[1] : undefined
  if (d && hasTools) {
    if (assistantCalls === 0)
      return {
        tool: {
          name: 'bash',
          args: { command: writeAndCommit(d), description: 'write the deliverable' },
        },
      }
    return { text: `Done (e2e stub, ${heading}).` }
  }
  return { text: `e2e stub: no script for this request (heading ${heading ?? 'none'}).` }
}

/**
 * Panel lane answer (JDG lanePrompt / lane-verdict), or null when the request is no panel call. The lane is
 * the `lane` attribute of the untrusted-material fences; red when E2E_STUB_CONFIG lists `lane:<id>`.
 */
export function panelAnswer(system: string, user: string): string | null {
  if (!system.startsWith('You are an independent reviewer.')) return null
  const lane = /<untrusted-material lane="([^"]+)"/.exec(user)?.[1] ?? 'unknown'
  if (!isRed(`lane:${lane}`)) return JSON.stringify({ passed: true, findings: [] })
  const criteria = system.split('Criteria (use the id as the finding category):')[1] ?? ''
  const category = /^- ([^:\n]+):/m.exec(criteria)?.[1] ?? lane
  const material = /<untrusted-material lane="[^"]+" input="([^"]+)">\n([^\n]*)/.exec(user)
  return JSON.stringify({
    passed: false,
    findings: [
      {
        severity: 'major',
        category,
        title: `e2e stub: lane ${lane} configured red`,
        detail:
          'The e2e stub upstream was configured to answer red for this lane (E2E_STUB_CONFIG).',
        reproduction: {
          quote: (material?.[2] ?? lane).slice(0, 80) || lane,
          path: material?.[1] ?? lane,
        },
      },
    ],
  })
}

// ---------------------------------------------------------------- wire

let seq = 0
function chunk(id: string, model: string, delta: Obj, finish: string | null, usage?: Obj): string {
  return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`
}

export function sse(turn: Turn, model: string, promptChars: number): string {
  const id = `e2e-${++seq}`
  const usage = { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: 0, total_tokens: 0 }
  let out = chunk(id, model, { role: 'assistant' }, null)
  if ('text' in turn) {
    out += chunk(id, model, { content: turn.text }, null)
    usage.completion_tokens = Math.ceil(turn.text.length / 4)
    out += chunk(id, model, {}, 'stop')
  } else {
    const args = JSON.stringify(turn.tool.args)
    out += chunk(
      id,
      model,
      {
        tool_calls: [
          {
            index: 0,
            id: `call_${id}`,
            type: 'function',
            function: { name: turn.tool.name, arguments: args },
          },
        ],
      },
      null,
    )
    usage.completion_tokens = Math.ceil(args.length / 4)
    out += chunk(id, model, {}, 'tool_calls')
  }
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
  out += `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage })}\n\n`
  return out + 'data: [DONE]\n\n'
}

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = []
  for await (const c of req) parts.push(c as Buffer)
  return Buffer.concat(parts).toString('utf8')
}

export function startStub(port: number): ReturnType<typeof createServer> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end()
        return
      }
      const raw = await readBody(req)
      let body: Obj
      try {
        body = JSON.parse(raw) as Obj
      } catch {
        res.writeHead(400).end('bad json')
        return
      }
      const turn = script(body)
      const model = String(body.model ?? 'e2e-stub')
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          model,
          turn: 'text' in turn ? `text:${turn.text.slice(0, 60)}` : `tool:${turn.tool.name}`,
        }),
      )
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.end(sse(turn, model, raw.length))
        return
      }
      const message =
        'text' in turn
          ? { role: 'assistant', content: turn.text }
          : {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: `call_${++seq}`,
                  type: 'function',
                  function: { name: turn.tool.name, arguments: JSON.stringify(turn.tool.args) },
                },
              ],
            }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: `e2e-${seq}`,
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message, finish_reason: 'text' in turn ? 'stop' : 'tool_calls' }],
          usage: {
            prompt_tokens: Math.ceil(raw.length / 4),
            completion_tokens: 10,
            total_tokens: Math.ceil(raw.length / 4) + 10,
          },
        }),
      )
    })().catch((err) => {
      console.error(err)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  server.listen(port, '127.0.0.1')
  return server
}

if (require.main === module) {
  const port = Number(process.env.E2E_STUB_PORT ?? 18089)
  startStub(port)
  console.log(`e2e stub upstream on 127.0.0.1:${port} (scripted model, not a real one)`)
}
